// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Personal Server — Database layer (`better-sqlite3` API, linked via
 * `server/sqlite-driver.ts`; see that module for why the driver package is
 * named in exactly one place).
 *
 * The reference implementation talks to SQLite synchronously. Callers do:
 *
 *     const db = getDb();
 *     const row = db.prepare('SELECT ... WHERE id = ?').get(id);
 *     const list = db.prepare('SELECT ... WHERE stream = ?').all(stream);
 *     db.prepare('INSERT ...').run(...);
 *     const tx = db.transaction(fn);
 *
 * `db.prepare(text)` is transparently cached: calling it with the same SQL
 * text returns the same `Statement` instance. `better-sqlite3`'s docs
 * explicitly recommend preparing statements once and reusing them; caching
 * inside `prepare()` gives every call site that property without forcing
 * call sites to hoist statements to module scope.
 */

import { grantDigestOrNull, UNRECORDED_GRANTS_SQL } from "../lib/grant-digest.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { dirname } from "node:path";
import { load as loadSqliteVec } from "sqlite-vec";
import {
  CONNECTOR_ID_RENAME_MIGRATION_ID,
  describeConnectorIdRename,
  migrateRenamedConnectorIdsSqlite,
} from "./connector-id-rename-migration.ts";
import {
  makeConnectorInstanceId as canonicalConnectorInstanceId,
  makeConnectorInstanceSourceBindingKey as canonicalSourceBindingKey,
} from "./connector-instance-utils.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { upgradeSqliteStoredAccessTokens } from "./access-token-upgrade.ts";
import { GRANT_LIFECYCLE_SCHEMA, SQLITE_GRANT_FIRST_ENDING_SCHEMA } from "./grant-lifecycle-schema.ts";
import { RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID } from "./postgres-migration-ledger.ts";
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
import { requireSystemScope, type SystemScope, systemScope } from "./person-scope.ts";
import { registerSqliteFunctions } from "./sqlite-functions.ts";
import { installSqliteRecordLiveCounts } from "./record-live-counts.ts";
import { RECORD_REJECTION_GENERATION, recordRejectionReplayKey } from "./record-rejection-replay-key.ts";
import { SqliteDriver } from "./sqlite-driver.ts";
import {
  openSqliteDatabase,
  resolveDatabaseEncryptionKey,
  type SqliteEncryptionOptions,
} from "./sqlite-encryption.ts";
import { PRE_UPGRADE_SCHEDULE_GENERATION, QUEUED_LEASE_STATUSES_SQL } from "./schedule-generation.ts";
import type { PreparingRecordsMarker } from "./preparing-records-marker.ts";
import { bumpStorageGeneration } from "./storage-generation.ts";

const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 30_000;
const LEGACY_SYNC_STATE_OWNER_SUBJECT_ID = "owner_local";
const Database = SqliteDriver;

type SqliteRow = Record<string, unknown>;
interface SqliteRunResult {
  changes: number;
  lastInsertRowid: bigint | number;
}

interface SqliteStatement {
  all: <T = SqliteRow>(...params: unknown[]) => T[];
  get: <T = SqliteRow>(...params: unknown[]) => T | undefined;
  run: (...params: unknown[]) => SqliteRunResult;
}

interface SqliteDatabase {
  readonly name: string;
  close: () => SqliteDatabase;
  exec: (source: string) => SqliteDatabase;
  function: (name: string, options: { deterministic?: boolean }, fn: (...args: unknown[]) => unknown) => SqliteDatabase;
  loadExtension: (file: string, entrypoint?: string) => void;
  pragma: (source: string, options?: { simple?: boolean }) => unknown;
  prepare: (sql: string) => SqliteStatement;
  transaction: <T>(fn: () => T) => (() => T) & { immediate: () => T };
  serialize: () => Buffer;
  readonly inTransaction: boolean;
}
type VectorIndexKind = "sqlite-vec" | "blob-flat";
type DatabaseHandle = SqliteDatabase & { vectorIndexKind: VectorIndexKind };

interface SqliteErrorLike {
  code?: string;
  message?: string;
}

interface BusyRetryEvent {
  attempt: number;
  delay: number;
  err: unknown;
}

interface BusyRetryOptions {
  initialDelayMs?: number;
  maxAttempts?: number;
  maxDelayMs?: number;
  onRetry?: ((event: BusyRetryEvent) => void) | undefined;
  sleep?: (milliseconds: number) => Promise<void>;
  sleepSync?: (milliseconds: number) => void;
}

interface NormalizedBusyRetryOptions {
  initialDelayMs: number;
  maxAttempts: number;
  maxDelayMs: number;
  onRetry: ((event: BusyRetryEvent) => void) | null;
}

interface BusyRetryState {
  attempt: number;
}

interface SchemaMigrationEvent {
  backfilledRows?: number;
  changes?: number;
  droppedProviderId?: boolean;
  name: string;
  rebuilt?: boolean;
  [key: string]: unknown;
}

interface SqliteMasterRow {
  sql: string | null;
}

interface SqliteCountRow {
  count: number;
}

interface ConnectorStateRow {
  connector_id: string;
  connector_instance_id?: string | null;
  state_json: string;
  stream: string;
  updated_at: string;
}

interface ConnectorScopedRow {
  connector_id: string;
  connector_instance_id?: string | null;
}

interface GrantConnectorStateRow extends ConnectorStateRow {
  grant_id: string;
}

interface LocalDeviceSourceRow {
  connector_id: string;
  connector_instance_id: string | null;
  created_at: string | null;
  device_id: string;
  display_name: string | null;
  local_binding_id: string;
  owner_subject_id: string;
  revoked_at: string | null;
  source_instance_id: string;
  status: string;
  updated_at: string | null;
}

interface ConnectorInstanceIdRow {
  connector_instance_id: string;
}

interface ConnectorIdRow {
  connector_id: string;
  gap_id?: number;
}

interface BlobRow {
  blob_id: string;
  connector_id: string;
}

interface LexicalIndexRow extends ConnectorScopedRow {
  field: string;
  record_key: string;
  stream: string;
  text: string;
}

interface LexicalMetaRow extends ConnectorScopedRow {
  fields_fingerprint: string;
  stream: string;
  updated_at: string;
}

interface RecordStorageRow extends ConnectorScopedRow {
  deleted: number;
  deleted_at: string | null;
  emitted_at: string;
  id?: number;
  record_json: string | null;
  record_key: string;
  stream: string;
  version: number;
}

interface VersionCounterRow extends ConnectorScopedRow {
  max_version: number;
  stream: string;
}

interface BlobBindingRow extends ConnectorScopedRow {
  blob_id: string;
  json_path: string;
  record_key: string;
  stream: string;
}

interface ScheduleRow extends ConnectorScopedRow {
  created_at: string;
  enabled: number;
  interval_seconds: number;
  jitter_seconds: number;
  updated_at: string;
}

interface ActiveRunRow extends ConnectorScopedRow {
  run_id: string;
  scenario_id: string;
  started_at: string;
  trace_id: string;
}

interface SchedulerHistoryRow extends ConnectorScopedRow {
  attempt: number;
  checkpoint_summary_json: string | null;
  completed_at: string;
  connector_error_json: string | null;
  error: string | null;
  failure_reason: string | null;
  id?: number;
  known_gaps_json: string;
  records_emitted: number;
  reported_records_emitted: number | null;
  run_id: string | null;
  source_json: string;
  started_at: string;
  status: string;
  terminal_reason: string | null;
  trace_id: string | null;
}

interface LastRunRow extends ConnectorScopedRow {
  last_run_time_ms: number;
  updated_at: string;
}

interface SemanticIndexRow extends ConnectorScopedRow {
  input_identity?: string | null;
  embedding?: Uint8Array;
  record_key: string;
  rowid?: number;
  scope_key: string;
}

interface SemanticMetaRow extends ConnectorScopedRow {
  dimensions: number;
  distance_metric: string;
  fields_fingerprint: string;
  model_id: string;
  stream: string;
  updated_at: string;
}

interface LegacyInstanceRow {
  connector_id: string;
  connector_instance_id: string;
  created_at: string;
  display_name: string;
  owner_subject_id: string;
  revoked_at: string | null;
  status: string;
  updated_at: string;
}

interface AccountDestinationRow {
  connector_instance_id: string;
  source_binding_key: string;
  source_kind: string;
  status: string;
}

export interface InitDbOptions extends BusyRetryOptions, SqliteEncryptionOptions {
  busyTimeoutMs?: number;
  onSchemaMigration?: (event: SchemaMigrationEvent) => void;
  onSchemaRetry?: (event: BusyRetryEvent) => void;
  preparing?: PreparingRecordsMarker;
}

type MigrationOptions = Pick<InitDbOptions, "onSchemaMigration">;

const BROWSER_SURFACE_LEASE_CREATE_TABLE_NAME_PATTERN =
  /^(CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?:"browser_surface_leases"|browser_surface_leases)/i;

let db: DatabaseHandle | null = null;
let sqliteMemorySchemaSnapshot: Buffer | null = null;
let sqliteSchemaSnapshotRestores = 0;

/** How many databases this process opened from a schema snapshot (tests only). */
export function sqliteSchemaSnapshotRestoreCountForTests(): number {
  return sqliteSchemaSnapshotRestores;
}
let sqliteStoreCacheGeneration = 0;
let sqliteStoreCacheIdentity = "sqlite:closed:0";

export function getDb(): DatabaseHandle {
  return db as DatabaseHandle;
}

export function getSqliteStoreCacheIdentity(): string {
  return sqliteStoreCacheIdentity;
}

/**
 * Puts every committed SQLite change on the disk. With `synchronous = NORMAL` a commit is in the write-ahead log but
 * not yet flushed, so a power cut can lose it. Flushing the log covers each earlier commit, as `synchronous = FULL`
 * does, without making each commit of a sync pay for it. PostgreSQL and in-memory databases have nothing to flush here.
 */
export async function flushSqliteCommits(): Promise<void> {
  const path = db?.name;
  if (!path || path === ":memory:") {
    return;
  }
  let log: FileHandle;
  try {
    log = await open(`${path}-wal`, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  try {
    await log.datasync();
  } finally {
    await log.close();
  }
}

/**
 * Close the module-scoped database, if any. Shutdown paths and test teardown
 * call this explicitly so the process releases its WAL file locks cleanly.
 *
 * NOTE: `initDb()` deliberately does NOT call this. See `detachDb()` below.
 */
export function closeDb(): void {
  if (db) {
    try {
      db.close();
    } catch {
      /* best-effort */
    }
    db = null;
  }
  sqliteStoreCacheGeneration += 1;
  sqliteStoreCacheIdentity = `sqlite:closed:${sqliteStoreCacheGeneration}`;
  // Storage-lifecycle fence (server/storage-generation.ts): any deferred
  // index-maintenance work scheduled against the handle this just closed
  // must never run against whatever handle a later initDb() attaches.
  bumpStorageGeneration();
}

/**
 * Drop the module-scoped reference to the current handle WITHOUT closing it,
 * and advance the store-cache generation.
 *
 * `initDb()` used to call `closeDb()` here. That made booting a second server
 * instance in one process silently close the FIRST instance's database: the
 * first instance still held the handle `initDb` had returned to it, but the
 * underlying connection was now closed, so every subsequent query on it threw
 * `The database connection is not open`. On a personal-data server that is a
 * cross-instance state-bleed defect, not merely a stability one.
 *
 * Detaching instead means instances cannot interfere: whoever holds a handle
 * keeps a working handle, and each is responsible for closing its own. Two
 * `better-sqlite3` connections to the same WAL file within one process
 * coexist fine, so this does not reintroduce the startup lock contention that
 * the original `closeDb()` call was guarding against — the sibling-process
 * case that motivated it is handled by the busy-timeout/retry path, and real
 * shutdown still calls `closeDb()` explicitly.
 */
function detachDb(): void {
  db = null;
  sqliteStoreCacheGeneration += 1;
  sqliteStoreCacheIdentity = `sqlite:closed:${sqliteStoreCacheGeneration}`;
  // Storage-lifecycle fence: the handle a caller previously attached is no
  // longer the module's current handle, even though it may still be open
  // and usable by whoever holds it directly. Deferred work that only holds
  // a GENERATION (not the handle itself) must re-check before running.
  bumpStorageGeneration();
}

function resolveSqliteBusyTimeoutMs(
  value: string | number | undefined = process.env.PDPP_SQLITE_BUSY_TIMEOUT_MS
): number {
  if (value === undefined || value === "") {
    return DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  }
  const timeout = Number(value);
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new Error(`PDPP_SQLITE_BUSY_TIMEOUT_MS must be a non-negative number, got ${value}`);
  }
  return Math.floor(timeout);
}

/**
 * Best-effort retry wrapper for SQLite writes that race against a
 * still-shutting-down sibling process. The canonical case: `node --watch`
 * (and Docker dev compose, which runs `node --watch`) restarts the server
 * after an edit. SQLite's per-process `busy_timeout` retries are usually
 * enough, but on slow hosts and bind-mounted volumes the new process can
 * occasionally observe a `SQLITE_BUSY` from the old process's WAL writer
 * faster than the busy-timeout window covers (e.g., the old process held
 * a mid-startup write transaction that `db.close()` rolled back, but the
 * `-shm`/`-wal` lock wasn't visible-as-released yet to the new opener).
 *
 * Use this only for startup writes that:
 *   - are bounded and idempotent (seeds, reconciles), and
 *   - we'd rather retry than fail-the-process on transient contention.
 *
 * Persistent locks still surface — once the retry budget is exhausted we
 * rethrow with the original error so operators see a real diagnostic.
 *
 * Spec note: the `PDPP_SQLITE_BUSY_TIMEOUT_MS` ceiling already bounds
 * SQLite's own retry loop. This helper layers a small bounded application
 * retry on top so we don't re-enter SQLite immediately after a busy
 * failure — backoff gives the sibling process time to finish closing.
 */
// The whole BUSY and LOCKED result-code family, extended codes included
// (SQLITE_BUSY_RECOVERY, SQLITE_BUSY_TIMEOUT, SQLITE_LOCKED_SHAREDCACHE, ...).
const TRANSIENT_LOCK_CODE = /^SQLITE_(?:BUSY|LOCKED)(?:_[A-Z]+)*$/;

export function isTransientSqliteLockError(err: unknown): boolean {
  if (!err) {
    return false;
  }
  const sqliteError = typeof err === "object" ? (err as SqliteErrorLike) : null;
  // An explicit SQLite code is definitive: a nontransient code is never
  // retried because its message happens to mention a lock.
  if (typeof sqliteError?.code === "string" && sqliteError.code.length > 0) {
    return TRANSIENT_LOCK_CODE.test(sqliteError.code);
  }
  const message = typeof sqliteError?.message === "string" ? sqliteError.message : "";
  return message.includes("database is locked") || message.includes("database table is locked");
}

/**
 * Synchronous busy retry for the bootstrap writer lock and other sync callers.
 * Each attempt also observes the connection's busy_timeout; the backoff below
 * adds 1.5s across the default five attempts, not a wall-clock timeout itself.
 */
const MAX_BUSY_RETRY_ATTEMPTS = 10;

// Normalize the shared retry knobs for the busy-retry helpers. Defaults: 5
// attempts, 100ms initial backoff doubling to a 1.5s ceiling. Clamps keep the
// invariants the loop relies on (attempts >= 1, delays non-negative, ceiling
// never below the floor).
function normalizeBusyRetryOptions(opts: BusyRetryOptions): NormalizedBusyRetryOptions {
  const maxAttempts = opts.maxAttempts ?? 5;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_BUSY_RETRY_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be an integer from 1 to ${MAX_BUSY_RETRY_ATTEMPTS}`);
  }
  const initialDelayMs =
    typeof opts.initialDelayMs === "number" && Number.isFinite(opts.initialDelayMs)
      ? Math.max(0, opts.initialDelayMs)
      : 100;
  const maxDelayMs =
    typeof opts.maxDelayMs === "number" && Number.isFinite(opts.maxDelayMs)
      ? Math.max(initialDelayMs, opts.maxDelayMs)
      : 1500;
  const onRetry = typeof opts.onRetry === "function" ? opts.onRetry : null;
  return { initialDelayMs, maxAttempts, maxDelayMs, onRetry };
}

// Exponential backoff for retry `attempt` (1-based), capped at `maxDelayMs`.
function computeBusyRetryDelay(attempt: number, initialDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
}

function getMappedValue<T>(values: ReadonlyMap<string, T>, key: string): T {
  const value = values.get(key);
  if (value === undefined) {
    throw new Error(`Missing mapped value for ${key}`);
  }
  return value;
}

// Decide the next step after a caught error in a busy-retry loop. Rethrows a
// non-transient error or the current transient error when the retry budget is
// exhausted; otherwise returns the backoff delay to wait before the next
// attempt (after advancing `state.attempt` and firing `onRetry`). Shared by
// the sync and async runners — only their wait mechanism differs.
function nextBusyRetryDelay(err: unknown, state: BusyRetryState, cfg: NormalizedBusyRetryOptions): number {
  if (!isTransientSqliteLockError(err)) {
    throw err;
  }
  state.attempt += 1;
  if (state.attempt >= cfg.maxAttempts) {
    throw err;
  }
  const delay = computeBusyRetryDelay(state.attempt, cfg.initialDelayMs, cfg.maxDelayMs);
  if (cfg.onRetry) {
    cfg.onRetry({ attempt: state.attempt, delay, err });
  }
  return delay;
}

// Select the injected or default wait strategy independently of retry execution.
function selectBusyRetryWait(opts: BusyRetryOptions, sync: true): (milliseconds: number) => void;
function selectBusyRetryWait(opts: BusyRetryOptions, sync: false): (milliseconds: number) => Promise<void>;
function selectBusyRetryWait(
  opts: BusyRetryOptions,
  sync: boolean
): ((milliseconds: number) => void) | ((milliseconds: number) => Promise<void>) {
  const sleep = sync ? opts.sleepSync : opts.sleep;
  if (typeof sleep === "function") {
    return sleep;
  }
  return sync
    ? (ms) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          /* busy-wait */
        }
      }
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function runWithSqliteBusyRetrySync<T>(fn: () => T, opts: BusyRetryOptions = {}): T {
  const cfg = normalizeBusyRetryOptions(opts);
  const sleepSync = selectBusyRetryWait(opts, true);

  const state = { attempt: 0 };
  for (;;) {
    try {
      return fn();
    } catch (err: unknown) {
      const delay = nextBusyRetryDelay(err, state, cfg);
      sleepSync(delay);
    }
  }
}

export async function runWithSqliteBusyRetry<T>(fn: () => T | Promise<T>, opts: BusyRetryOptions = {}): Promise<T> {
  const cfg = normalizeBusyRetryOptions(opts);
  const sleep = selectBusyRetryWait(opts, false);

  const state = { attempt: 0 };
  const attempt = async (): Promise<T> => {
    try {
      return await fn();
    } catch (err: unknown) {
      const delay = nextBusyRetryDelay(err, state, cfg);
      await sleep(delay);
      return attempt();
    }
  };
  return attempt();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS connectors (
  connector_id TEXT PRIMARY KEY,
  manifest     TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS connector_definition_origins (
  connector_id TEXT PRIMARY KEY REFERENCES connectors(connector_id) ON DELETE CASCADE,
  origin TEXT NOT NULL CHECK (origin IN ('shipped', 'added_on_server'))
);

-- Content digest of the manifest first accepted under each (connector, version),
-- kept independent of which revision is current so a superseded version's
-- accepted content is still protected from equivocation. The same table holds the
-- digest of each accepted source declaration, with its source.id as connector_id.
CREATE TABLE IF NOT EXISTS connector_accepted_declarations (
  connector_id        TEXT NOT NULL,
  declaration_version TEXT NOT NULL,
  content_digest      TEXT NOT NULL,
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
  owner_subject_id      TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked', 'draft')),
  source_kind           TEXT NOT NULL CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual')),
  source_binding_key    TEXT NOT NULL,
  source_binding_json   TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  revoked_at            TEXT,
  -- Monotonic per-connection identity of the registered manifest content.
  -- This is intentionally an event counter, not a wall-clock value: a
  -- remove/re-add ABA advances twice even when no reader observes the middle.
  manifest_generation   INTEGER NOT NULL DEFAULT 0,
  -- Monotonic receipt for every supported canonical mutation belonging to this
  -- connector instance. Backend-native source triggers advance it in the same
  -- transaction as the mutation; readers use CAST(... AS TEXT) so BIGINT-sized
  -- values never pass through JavaScript Number.
  source_revision       INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key),
  FOREIGN KEY(connector_id) REFERENCES connectors(connector_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_connector_instances_owner_connector_status
  ON connector_instances(owner_subject_id, connector_id, status);
CREATE INDEX IF NOT EXISTS idx_connector_instances_owner_identity_page
  ON connector_instances(owner_subject_id, connector_id, created_at, connector_instance_id);

CREATE TABLE IF NOT EXISTS record_rejection_quota (
  owner_subject_id      TEXT PRIMARY KEY,
  pending_payload_bytes INTEGER NOT NULL DEFAULT 0 CHECK (pending_payload_bytes >= 0),
  pending_receipt_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_receipt_count >= 0),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS record_rejections (
  receipt_id            TEXT PRIMARY KEY,
  owner_subject_id      TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  stream                TEXT NOT NULL,
  run_id                TEXT,
  first_input_index     INTEGER NOT NULL CHECK (first_input_index >= 0),
  latest_input_index    INTEGER NOT NULL CHECK (latest_input_index >= 0),
  first_run_id          TEXT,
  latest_run_id         TEXT,
  reason_code           TEXT NOT NULL,
  payload               BLOB NOT NULL,
  payload_sha256        TEXT NOT NULL,
  payload_bytes         INTEGER NOT NULL CHECK (payload_bytes >= 0),
  rejection_generation  TEXT NOT NULL DEFAULT '${RECORD_REJECTION_GENERATION}',
  replay_key            TEXT NOT NULL UNIQUE,
  replay_count          INTEGER NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stale_after_acceptance')),
  accepted_run_id       TEXT,
  accepted_record_key   TEXT,
  accepted_at           TEXT,
  created_at            TEXT NOT NULL,
  last_seen_at          TEXT NOT NULL,
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
  FOREIGN KEY(owner_subject_id) REFERENCES record_rejection_quota(owner_subject_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_record_rejections_connection_page
  ON record_rejections(owner_subject_id, connector_instance_id, created_at, receipt_id);
CREATE INDEX IF NOT EXISTS idx_record_rejections_connection_receipt
  ON record_rejections(owner_subject_id, connector_instance_id, receipt_id);

-- Durable record that a connector-instance IDENTITY was owner-deleted.
-- connector_instance_id is deterministic (hash of owner + connector +
-- source_kind + source_binding_key), so once deleteConnection removes the
-- connector_instances row, that same id/binding key is free to be reused by
-- a later upsert (e.g. a device-exporter re-enrollment under the same
-- local_binding_name). This table is the durable fact that blocks that
-- reuse: upsert's no-existing-row path checks it and fails closed with
-- connection_tombstoned instead of silently resurrecting the identity.
-- Identity + timestamp only -- no configuration, secrets, or record data.
-- See openspec/changes/fix-owner-delete-resurrection.
CREATE TABLE IF NOT EXISTS connector_instance_tombstones (
  connector_instance_id TEXT PRIMARY KEY,
  owner_subject_id      TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  source_kind           TEXT NOT NULL,
  source_binding_key    TEXT NOT NULL,
  deleted_at            TEXT NOT NULL,
  UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key)
);

-- Reversible alias/read-model grouping of a recovered-fragment connector
-- instance under the canonical connector instance for the SAME real
-- provider account. This table is deliberately the ONLY mechanism for
-- account unification: no code path physically rewrites a fragment's own
-- connector_instance_id, moves its records, or deletes it. Every read
-- surface that must present "one logical account" (Sources, Explore,
-- lexical/semantic search, source detail, public read identity) resolves
-- through connector-instance-canonicalization.ts, which reads this table.
-- Grouping a fragment never affects credentials, schedules, or checkpoint
-- state -- those stay attached only to the canonical row (enforced by the
-- migration tool, not by a DB constraint, since credentials/schedules key
-- off connector_instance_id with no FK to this table).
-- connector_instance_id is the PRIMARY KEY: a fragment has exactly one
-- canonical target at a time (no fan-out), and the canonical row itself is
-- never a fragment (see assertion in the resolver / migration tool, not a DB
-- CHECK, since a cross-row self-reference isn't expressible as a CHECK).
-- Deleting a row is the complete rollback: the alias disappears and the
-- fragment reverts to being its own independently-visible connection.
CREATE TABLE IF NOT EXISTS connector_instance_groups (
  connector_instance_id           TEXT PRIMARY KEY,
  canonical_connector_instance_id TEXT NOT NULL,
  owner_subject_id                TEXT NOT NULL,
  reason                          TEXT NOT NULL,
  evidence                        TEXT NOT NULL DEFAULT '{}',
  grouped_by                      TEXT NOT NULL,
  grouped_at                      TEXT NOT NULL,
  CHECK (connector_instance_id <> canonical_connector_instance_id)
);
CREATE INDEX IF NOT EXISTS idx_connector_instance_groups_owner
  ON connector_instance_groups(owner_subject_id);
CREATE INDEX IF NOT EXISTS idx_connector_instance_groups_canonical
  ON connector_instance_groups(canonical_connector_instance_id);

-- A point-in-time fact about one client: the server re-ran the client-metadata
-- validation (server/cimd.ts) for an https client ID and it passed. It exists
-- for clients whose grants predate grants.trust_signal_json, which a grant
-- cannot honestly carry: a grant's signal is what the server relied on when it
-- issued that grant, and is shown to relying parties by token introspection.
-- Rows are written only by scripts/repair/verify-client-domains.ts (no runtime
-- path writes them, and none infers a row from the shape of a client ID).
-- Deleting a row is the complete rollback.
CREATE TABLE IF NOT EXISTS client_domain_verifications (
  client_id   TEXT PRIMARY KEY,
  status      TEXT NOT NULL CHECK (status = 'domain_control_verified'),
  method      TEXT NOT NULL,
  issuer      TEXT NOT NULL,
  verified_at TEXT NOT NULL
);

-- Per-connection encrypted static-secret credential store. A peer of the
-- instance-scoped storage / schedule state: a single connector-declared static
-- provider secret sealed at rest under the owner/operator key and keyed to
-- exactly one connector instance. The plaintext is NEVER
-- stored; sealed_secret is the AES-256-GCM token from credential-encryption.js
-- and is never returned by any read surface. See
-- add-static-secret-owner-connect-primitive design Decisions 1 & 7.
CREATE TABLE IF NOT EXISTS connector_instance_credentials (
  connector_instance_id TEXT PRIMARY KEY,
  owner_subject_id      TEXT NOT NULL,
  credential_kind       TEXT NOT NULL CHECK (credential_kind IN ('access_token', 'api_key', 'app_password', 'personal_access_token', 'secret_bundle', 'username_password')),
  sealed_secret         TEXT NOT NULL,
  fingerprint           TEXT,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'rejected')),
  captured_at           TEXT NOT NULL,
  rotated_at            TEXT,
  revoked_at            TEXT,
  rejected_at           TEXT,
  rejection_reason      TEXT,
  state_change_json     TEXT,
  saved_after_run       INTEGER,
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_connector_instance_credentials_owner_status
  ON connector_instance_credentials(owner_subject_id, status);

-- Durable, provenance-bearing connector configuration: an IMMUTABLE
-- per-connection revision ledger, not a mutable current-value table.
--
-- Design history: an earlier draft of this table stored one mutable row
-- per (connector_instance_id, key), overwritten in place on every write.
-- An adversarial design review (CONFIG-REDTEAM-CODEX.md, 2026-08-22) showed
-- that shape survives the exact incident it exists to fix: an agent holding
-- the owner's bearer token can still write a well-typed, fully-attributed
-- value, and a well-typed agent-authored write is not the same as an
-- owner-chosen one. The review's required invariant: a run consumes
-- collection-shaping configuration only from an immutable revision confirmed
-- by the connection's authenticated owner subject.
-- revision. Provenance origin is not authorization: every collection-scope
-- change starts proposed, regardless of whether its author says "owner".
-- Immutability plus a status column is what makes that gate expressible; a
-- table that overwrites its own history cannot
-- distinguish "proposed" from "silently superseded."
--
-- One row per (connector_instance_id, revision): revision is a
-- monotonically increasing integer scoped to the connection (assigned by
-- the store from the current max, matching the spine_events.event_seq
-- pattern already used for the same reason -- caller input cannot forge
-- ordering). The revision payload and provenance fields are immutable once
-- written. Lifecycle metadata (status, confirmed_by, and confirmed_at)
-- may be updated when a revision is activated or superseded; the active
-- pointer moves to the resulting revision. This is what lets exact
-- historical values remain queryable ("what was active when run R ran")
-- without a second history mechanism.
--
-- config_json holds the full config bundle for this revision (all
-- collection_scope + transport keys together), not one row per key: CAS
-- (optimistic concurrency) operates per connection generation, not per key,
-- so a per-key row would let two concurrent writers each "win" on a
-- different key of the same logical change -- exactly the merge hazard the
-- review rejects (finding #7). Coverage-proof invalidation is a separate
-- concern and is not performed by this table's activation writes.
--
-- Every provenance column is NOT NULL; origin is a closed enum with no
-- 'unknown' member. Platform-derived collection_scope rows always start
-- proposed; only a confirmation bound to the connection's authenticated
-- owner subject may move one to active. See
-- connector_instance_config_current below for "which
-- revision is in force now" and server/stores/connector-instance-config-store.ts
-- for the CAS and confirmation logic. Coverage-proof invalidation is outside
-- this schema transaction.
CREATE TABLE IF NOT EXISTS connector_instance_config_revisions (
  connector_instance_id TEXT NOT NULL,
  revision               INTEGER NOT NULL,
  config_json            TEXT NOT NULL,
  -- Closed, platform-owned contract identifier + version for the shape of
  -- config_json. A revision is only ever read by code that proves it
  -- understands the exact contract version -- never coerced across a
  -- version bump. See config_contract_version in the store module.
  config_contract_id      TEXT NOT NULL,
  config_contract_version INTEGER NOT NULL,
  -- Whether this revision shapes what the connector collects or only how
  -- it collects. A revision has one platform-derived classification: mixing
  -- collection_scope and transport keys in one config_json is allowed, but
  -- the revision as a
  -- whole is classified by whether ANY key in it is collection_scope,
  -- because that is what determines whether it may self-activate.
  option_kind             TEXT NOT NULL CHECK (option_kind IN ('collection_scope', 'transport')),
  origin                  TEXT NOT NULL CHECK (origin IN ('owner', 'agent', 'migration', 'default')),
  is_explicit              INTEGER NOT NULL CHECK (is_explicit IN (0, 1)),
  -- proposed:   written, but not yet the connection's active configuration
  --             (mandatory starting state for every collection_scope write
  --             -- see the store's platform-derived activation rule).
  -- active:     the revision a run resolves against right now.
  -- superseded: was active; a later revision replaced it.
  -- quarantined: server-detected integrity problem (e.g. an untrusted
  --             direct DB write) -- never runnable, never silently
  --             attributed to an author.
  -- rejected:   the OWNER was asked and said no. Distinct from superseded
  --             (a newer revision won, which says nothing about what he
  --             wanted) and from quarantined (a server integrity finding,
  --             not a decision). Terminal: never resurrected, never
  --             activated; a later change is a NEW revision.
  status                   TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'active', 'superseded', 'quarantined', 'rejected')),
  -- The collection-boundary fingerprint this revision's collection_scope
  -- keys resolve to, following the same declassification contract already
  -- proven for START.scope (see local-collection-scope.ts). NULL for a
  -- pure-transport revision, which cannot change the boundary.
  collection_boundary_fingerprint TEXT,
  source_of_change         TEXT NOT NULL,
  set_by                   TEXT NOT NULL,
  set_at                   TEXT NOT NULL,
  confirmed_by             TEXT,
  confirmed_at             TEXT,
  PRIMARY KEY (connector_instance_id, revision),
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_connector_instance_config_revisions_instance
  ON connector_instance_config_revisions(connector_instance_id, revision);

-- "Which revision is active right now" for a connection -- the single
-- server-authoritative pointer every run resolves against. Separated from
-- the revision ledger itself (rather than an is_active bool on the ledger
-- row) so appending or activating a revision and moving the pointer can be
-- coordinated in one transaction. Coverage-proof invalidation is outside
-- this schema transaction and must not be inferred from the pointer update.
-- The schema deliberately does not add a cross-table CHECK or trigger that
-- requires this pointer's row to be active: that is not portable across the
-- existing SQLite/Postgres schemas without a trigger/migration protocol. The
-- store instead fails closed at read time when a legacy or corrupt pointer
-- addresses a non-active revision.
CREATE TABLE IF NOT EXISTS connector_instance_config_current (
  connector_instance_id TEXT PRIMARY KEY,
  active_revision        INTEGER NOT NULL,
  -- Storage epoch: bumped on backup restore / re-import so a device
  -- holding a pre-restore revision number cannot silently win a
  -- compare-and-swap against post-restore state (review finding #7's
  -- restore case). A write's base_revision AND base_epoch must both match.
  storage_epoch           INTEGER NOT NULL DEFAULT 1,
  updated_at              TEXT NOT NULL,
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
  FOREIGN KEY(connector_instance_id, active_revision) REFERENCES connector_instance_config_revisions(connector_instance_id, revision)
);

CREATE TABLE IF NOT EXISTS acquisition_batches (
  batch_id              TEXT PRIMARY KEY,
  owner_subject_id      TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  acquisition_method    TEXT NOT NULL CHECK (acquisition_method IN ('provider_api', 'owner_artifact', 'device_sync', 'device_backup', 'browser_polyfill')),
  source_format         TEXT,
  parser_version        TEXT,
  artifact_sha256       TEXT,
  uploaded_file_name    TEXT,
  status                TEXT NOT NULL CHECK (status IN ('validated', 'committed', 'duplicate', 'failed')),
  event_time_start      TEXT,
  event_time_end        TEXT,
  parsed_count          INTEGER,
  accepted_count        INTEGER NOT NULL DEFAULT 0,
  duplicate_count       INTEGER NOT NULL DEFAULT 0,
  skipped_count         INTEGER NOT NULL DEFAULT 0,
  failed_count          INTEGER NOT NULL DEFAULT 0,
  media_coverage_json   TEXT,
  warnings_json         TEXT NOT NULL DEFAULT '[]',
  receipt_json          TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  FOREIGN KEY(connector_id) REFERENCES connectors(connector_id) ON DELETE RESTRICT,
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_acquisition_batches_connection_created
  ON acquisition_batches(connector_instance_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_acquisition_batches_owner_connector_artifact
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
CREATE INDEX IF NOT EXISTS idx_manual_import_sets_connection
  ON manual_import_sets(connection_id);

CREATE TABLE IF NOT EXISTS manual_upload_artifacts (
  artifact_id           TEXT PRIMARY KEY,
  owner_subject_id      TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  connector_instance_id TEXT,
  file_name             TEXT NOT NULL,
  staging_path          TEXT NOT NULL,
  final_path            TEXT,
  file_size_bytes       INTEGER NOT NULL DEFAULT 0,
  artifact_sha256       TEXT,
  status                TEXT NOT NULL CHECK (status IN ('uploaded', 'validating', 'staged', 'duplicate', 'failed')),
  acquisition_batch_id  TEXT,
  validation_json       TEXT,
  error_json            TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  -- The boot epoch of the process that owns this in-flight upload.
  -- An artifact stuck at uploaded/validating whose owner_epoch is not the
  -- current one is provably orphaned: the process that could have finished
  -- it is gone. NULL means "written before this column existed"; the sweep
  -- treats those as orphaned too, since no live process claims them.
  owner_epoch           TEXT,
  FOREIGN KEY(connector_id) REFERENCES connectors(connector_id) ON DELETE RESTRICT,
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE SET NULL,
  FOREIGN KEY(acquisition_batch_id) REFERENCES acquisition_batches(batch_id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_manual_upload_artifacts_connection_created
  ON manual_upload_artifacts(connector_instance_id, created_at DESC);

CREATE TABLE IF NOT EXISTS record_acquisition_provenance (
  connector_instance_id TEXT NOT NULL,
  stream                TEXT NOT NULL,
  record_key            TEXT NOT NULL,
  batch_id              TEXT NOT NULL,
  acquisition_method    TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  PRIMARY KEY(connector_instance_id, stream, record_key, batch_id),
  FOREIGN KEY(batch_id) REFERENCES acquisition_batches(batch_id) ON DELETE CASCADE,
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_record_acquisition_provenance_record
  ON record_acquisition_provenance(connector_instance_id, stream, record_key);

CREATE TABLE IF NOT EXISTS grants (
  grant_id       TEXT PRIMARY KEY,
  subject_id     TEXT NOT NULL,
  client_id      TEXT NOT NULL,
  storage_binding_json TEXT,
  grant_json     TEXT NOT NULL,
  trust_signal_json TEXT,
  access_mode    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  consumed       INTEGER NOT NULL DEFAULT 0,
  issued_at      TEXT NOT NULL,
  expires_at     TEXT,
  trace_id       TEXT,
  scenario_id    TEXT,
  grant_digest   TEXT
);

${GRANT_LIFECYCLE_SCHEMA}
${SQLITE_GRANT_FIRST_ENDING_SCHEMA}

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
  accepted_legacy_source_aliases_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (subject_id, internal_instance_id)
);
CREATE TABLE IF NOT EXISTS pairwise_as_instance_authority_versions (
  subject_id TEXT NOT NULL,
  internal_instance_id TEXT NOT NULL,
  canonical_source_id TEXT NOT NULL,
  declaration_version TEXT NOT NULL,
  accepted_legacy_source_aliases_json TEXT NOT NULL DEFAULT '[]',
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

CREATE TABLE IF NOT EXISTS tokens (
  token_id      TEXT PRIMARY KEY,
  grant_id      TEXT,
  package_id    TEXT,
  refresh_family_id TEXT,
  owner_session_id_hash TEXT,
  internal_owner_bearer INTEGER NOT NULL DEFAULT 0,
  subject_id    TEXT NOT NULL,
  client_id     TEXT,
  token_kind    TEXT NOT NULL,
  expires_at    TEXT,
  revoked       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS access_token_aliases (
  -- A later delivery of a token that was already delivered; see server/stores/access-token-store.ts.
  token_digest  TEXT PRIMARY KEY,
  token_id      TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  FOREIGN KEY(token_id) REFERENCES tokens(token_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_access_token_aliases_token ON access_token_aliases(token_id);

CREATE TABLE IF NOT EXISTS consent_exchange_codes (
  code_hash      TEXT PRIMARY KEY,
  proof_hash     TEXT,
  token_id       TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  redeemed_at    TEXT,
  FOREIGN KEY(token_id) REFERENCES tokens(token_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_consent_exchange_codes_expiry
  ON consent_exchange_codes(expires_at);

CREATE TABLE IF NOT EXISTS pending_consents (
  device_code              TEXT PRIMARY KEY,
  user_code                TEXT NOT NULL UNIQUE,
  params_json              TEXT NOT NULL,
  status                   TEXT NOT NULL DEFAULT 'pending',
  subject_id               TEXT,
  grant_id                 TEXT,
  token_id                 TEXT,
  ai_training_consented    INTEGER,
  request_id               TEXT,
  trace_id                 TEXT,
  scenario_id              TEXT,
  created_at               TEXT NOT NULL,
  expires_at               TEXT NOT NULL,
  approved_at              TEXT,
  denied_at                TEXT,
  interval_seconds         INTEGER NOT NULL DEFAULT 2,
  last_polled_at           TEXT,
  approval_review_revision TEXT,
  approval_review_digest   TEXT,
  approval_review_json     TEXT,
  -- approval_id is a non-redeemable opaque public id projected to operator
  -- read surfaces (/_ref/approvals) so callers cannot lift the live
  -- device_code (which is bearer-equivalent in the consent flow when
  -- combined with /consent/approve) from a public projection. The
  -- internal device_code remains the authoritative join key for the form
  -- approve/deny POSTs and the request_uri.
  approval_id              TEXT UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_pending_consents_status_expires
  ON pending_consents(status, expires_at);

CREATE TABLE IF NOT EXISTS consent_challenges (
  id TEXT PRIMARY KEY,
  owner_subject_id TEXT NOT NULL,
  authorization_request_json TEXT NOT NULL,
  client_json TEXT NOT NULL,
  render_model_inputs_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'expired')),
  decision_digest TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_consent_challenges_owner_status_expires
  ON consent_challenges(owner_subject_id, status, expires_at);

CREATE TABLE IF NOT EXISTS agent_connect_attempts (
  id                TEXT PRIMARY KEY,
  request_uri       TEXT NOT NULL,
  client_id         TEXT,
  polling_code_hash TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending',
  approval_url      TEXT NOT NULL,
  token_url         TEXT NOT NULL,
  interval_seconds  INTEGER NOT NULL DEFAULT 2,
  created_at        TEXT NOT NULL,
  expires_at_ms     INTEGER NOT NULL,
  completed_at      TEXT,
  grant_id          TEXT,
  grant_json        TEXT,
  token             TEXT,
  response_json     TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_connect_attempts_request_uri
  ON agent_connect_attempts(request_uri, status);

CREATE INDEX IF NOT EXISTS idx_agent_connect_attempts_status_expires
  ON agent_connect_attempts(status, expires_at_ms);

CREATE TABLE IF NOT EXISTS owner_device_auth (
  device_code        TEXT PRIMARY KEY,
  user_code          TEXT NOT NULL UNIQUE,
  client_id          TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending',
  subject_id         TEXT,
  token_id           TEXT,
  interval_seconds   INTEGER NOT NULL DEFAULT 5,
  last_polled_at     TEXT,
  created_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  approved_at        TEXT,
  denied_at          TEXT,
  request_id         TEXT,
  trace_id           TEXT,
  scenario_id        TEXT,
  -- Wrong user codes typed against this request. The limit-th one moves the row
  -- to 'expired' in the same statement (see record-wrong-code.sql).
  wrong_attempts     INTEGER NOT NULL DEFAULT 0,
  -- approval_id mirrors the column on pending_consents — see comment there.
  -- The owner-device flow's device_code is the literal bearer for
  -- POST /oauth/token; projecting it to operator surfaces is a
  -- direct credential leak.
  approval_id        TEXT UNIQUE
);

-- The cookie value is a random credential. Only its SHA-256 hash is stored;
-- session metadata is retained so the owner can inspect and revoke devices.
CREATE TABLE IF NOT EXISTS owner_sessions (
  id_hash       TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL UNIQUE,
  subject_id    TEXT NOT NULL,
  device_key    TEXT,
  label         TEXT NOT NULL,
  user_agent    TEXT,
  ip_address    TEXT,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  revoked_at    INTEGER,
  UNIQUE(subject_id, device_key)
);

CREATE INDEX IF NOT EXISTS idx_owner_sessions_subject_active
  ON owner_sessions(subject_id, revoked_at, expires_at);

-- A person's Today visibility choice is independent for each connection kind.
CREATE TABLE IF NOT EXISTS owner_show_on_today_preferences (
  owner_subject_id TEXT NOT NULL,
  connection_id    TEXT NOT NULL,
  stream           TEXT NOT NULL,
  show_on_today    INTEGER NOT NULL CHECK (show_on_today IN (0, 1)),
  PRIMARY KEY (owner_subject_id, connection_id, stream)
);

-- Legacy single-owner password verifier. Read once by adoptInstallOwner, which
-- moves it into people.verifier_json and empties this table; nothing writes it
-- after that. Kept so an install from before several people can still upgrade.
CREATE TABLE IF NOT EXISTS owner_password_verifier (
  singleton      INTEGER PRIMARY KEY CHECK (singleton = 1),
  verifier_json  TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- One row per person who signs in to this install. subject_id is the
-- identity everything a person owns hangs off (sources, grants, tokens,
-- sessions), so the install owner keeps the subject they already had.
-- verifier_json is the person's own salted password verifier. NULL means the
-- install's environment password (or the desktop app) is the authority for
-- the install owner. recovery_code_hash is the SHA-256 of the one-time
-- recovery code; the code itself is shown once and never stored.
CREATE TABLE IF NOT EXISTS people (
  person_id          TEXT PRIMARY KEY,
  subject_id         TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  -- Where the name came from: the placeholder ('default'), an admin's invitation ('invite'), the person
  -- themself ('typed') or the sign-in service ('provider'). Only 'typed' is never replaced by a service's name.
  name_source        TEXT NOT NULL DEFAULT 'default' CHECK (name_source IN ('default', 'invite', 'typed', 'provider')),
  sign_in_name       TEXT UNIQUE CHECK (sign_in_name IS NULL OR sign_in_name = lower(sign_in_name)),
  verifier_json      TEXT,
  recovery_code_hash TEXT,
  is_admin           INTEGER NOT NULL DEFAULT 0,
  created_at         INTEGER NOT NULL,
  last_signed_in_at  INTEGER,
  removed_at         INTEGER,
  paused_at          INTEGER,
  purged_at          INTEGER,
  -- Admin help (people-sign-in-help.ts): off unless the person turns it on. The revision goes up on every
  -- change, and a help link is bound to the revision it was made under. The notice names the used link whose
  -- "Sam reset your sign-in" notice the person has not dismissed yet. The device hash is the SHA-256 of a
  -- secret kept in the browser where the person turned help on: a link works only there. The origin is the
  -- address that browser used then (its cookie belongs to that address), so a link is made on it.
  sign_in_help_on            INTEGER NOT NULL DEFAULT 0,
  sign_in_help_revision      INTEGER NOT NULL DEFAULT 0,
  sign_in_help_notice_link_id TEXT,
  sign_in_help_device_hash   TEXT,
  sign_in_help_origin        TEXT,
  -- Goes up when the person signs browsers out. The marks of known browsers (known-browser.ts) are bound to it.
  known_browser_revision     INTEGER NOT NULL DEFAULT 0
);

-- A pause has no deletion date. Removal starts the seven-day retention window.

-- What this install is, decided once. adopted_subject_id is the subject of the
-- install owner (person #1); startup refuses to run under a different one.
-- inviting_allowed_at is written once, only after the ownership check passes
-- (see people-upgrade.ts).
CREATE TABLE IF NOT EXISTS people_install_state (
  singleton           INTEGER PRIMARY KEY CHECK (singleton = 1),
  adopted_subject_id  TEXT,
  inviting_allowed_at INTEGER,
  -- Public fingerprint of the server's identity file (instance-identity-pin.ts), written once.
  instance_identity_fingerprint TEXT
);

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
  -- The groups the test sign-in sent, kept apart until Enable links the tested account (R26).
  tested_groups_json TEXT
);

CREATE TABLE IF NOT EXISTS people_oidc_identities (
  issuer TEXT NOT NULL,
  oidc_subject TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
  -- The client registration the link was made under. A provider can give each client its own subject for a person, so a
  -- link counts only while this is the active configuration's client.
  client_id TEXT,
  -- The service's email for this person, else its username. Shown under their name in People.
  contact TEXT,
  -- The person's picture from the service: the claim URL it came from, its image type, and the bytes (base64,
  -- so the same column serves both storage backends). Kept when the claim disappears or a fetch fails.
  picture_url TEXT,
  picture_content_type TEXT,
  picture_base64 TEXT,
  -- The service's latest name for this person, kept even while their own typed name is shown, so they can
  -- go back to it. Null until a sign-in through the service gives one.
  name TEXT,
  PRIMARY KEY (issuer, oidc_subject),
  UNIQUE (issuer, person_id)
);

CREATE TABLE IF NOT EXISTS people_invites (
  invite_id  TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  inviter_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  idempotency_key_hash TEXT,
  closed_at  INTEGER
);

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
  -- The service account that signed in, and the configuration that ran it: read back only while both are current.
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
  -- The groups their sign-in carried when they joined, from this account under this configuration: what "No longer
  -- in" compares with, while both are still the person's link.
  groups_json TEXT,
  oidc_subject TEXT NOT NULL,
  revision TEXT NOT NULL,
  -- The service's name when they joined: "Joined through" says it, whatever the service is called or replaced by later.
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

-- One-use links an admin makes for a person who turned on admin help (people-sign-in-help.ts). Only the
-- SHA-256 of the link's token is kept. A link works once, until expires_at, and only while the person is
-- active with help on at help_revision and the helper is an active admin. ended_at is set when it is
-- cancelled before use; the rows are the Activity history of both people.
CREATE TABLE IF NOT EXISTS people_sign_in_help_links (
  link_id       TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  person_id     TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
  helper_id     TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
  help_revision INTEGER NOT NULL,
  issued_at     INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  ended_at      INTEGER,
  ended_reason  TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('turned_off', 'replaced', 'access_ended', 'admin_role_removed', 'restored'))
);
CREATE INDEX IF NOT EXISTS idx_people_sign_in_help_links_person ON people_sign_in_help_links(person_id);
CREATE INDEX IF NOT EXISTS idx_people_sign_in_help_links_helper ON people_sign_in_help_links(helper_id);

CREATE INDEX IF NOT EXISTS idx_owner_device_auth_status_expires
  ON owner_device_auth(status, expires_at);

-- One window per owner for device user codes typed with no approval_id (they name no request when wrong, so
-- there is no request row to count them on). window_started_at is epoch seconds on the database's clock;
-- reserved is the places taken in the window. See server/queries/auth/owner-device-code-guesses/.
CREATE TABLE IF NOT EXISTS owner_device_code_guesses (
  owner_subject_id  TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL,
  reserved          INTEGER NOT NULL CHECK (reserved >= 0)
);

CREATE TABLE IF NOT EXISTS web_push_subscriptions (
  id                  TEXT PRIMARY KEY,
  owner_subject_id    TEXT NOT NULL,
  endpoint            TEXT NOT NULL,
  p256dh              TEXT NOT NULL,
  auth                TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  revoked_at          TEXT,
  last_success_at     TEXT,
  last_failure_at     TEXT,
  last_failure_reason TEXT,
  last_used_at        TEXT,
  user_agent          TEXT,
  platform            TEXT,
  device_label        TEXT,
  owner_session_hash  TEXT,
  registration_revision TEXT NOT NULL DEFAULT '',
  web_origin          TEXT
);

CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_owner_active
  ON web_push_subscriptions(owner_subject_id, revoked_at, updated_at);

CREATE TABLE IF NOT EXISTS device_exporters (
  device_id                  TEXT PRIMARY KEY,
  owner_subject_id           TEXT NOT NULL,
  display_name               TEXT NOT NULL,
  status                     TEXT NOT NULL DEFAULT 'active',
  agent_version              TEXT,
  collector_protocol_version TEXT,
  last_heartbeat_at          TEXT,
  last_error_json            TEXT,
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  revoked_at                 TEXT
);

CREATE INDEX IF NOT EXISTS idx_device_exporters_owner_status
  ON device_exporters(owner_subject_id, status, created_at);

CREATE TABLE IF NOT EXISTS device_ingest_credentials (
  credential_id     TEXT PRIMARY KEY,
  device_id         TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'active',
  created_at        TEXT NOT NULL,
  last_used_at      TEXT,
  revoked_at        TEXT,
  FOREIGN KEY(device_id) REFERENCES device_exporters(device_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_device_ingest_credentials_device_status
  ON device_ingest_credentials(device_id, status);

CREATE TABLE IF NOT EXISTS device_enrollment_codes (
  enrollment_code_id  TEXT PRIMARY KEY,
  code_hash           TEXT NOT NULL UNIQUE,
  owner_subject_id    TEXT NOT NULL,
  connector_id        TEXT NOT NULL,
  local_binding_id    TEXT NOT NULL,
  display_name        TEXT,
  device_id           TEXT,
  status              TEXT NOT NULL DEFAULT 'pending',
  created_at          TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  consumed_at         TEXT,
  revoked_at          TEXT,
  collection_scope_json TEXT,
  FOREIGN KEY(device_id) REFERENCES device_exporters(device_id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_device_enrollment_codes_owner_status
  ON device_enrollment_codes(owner_subject_id, status, expires_at);

CREATE TABLE IF NOT EXISTS device_source_instances (
  source_instance_id  TEXT PRIMARY KEY,
  device_id           TEXT NOT NULL,
  connector_id        TEXT NOT NULL,
  connector_instance_id TEXT,
  local_binding_id    TEXT NOT NULL,
  -- Peer axis to connector_instances.source_kind ('local_device' |
  -- 'browser_collector' for enrollment-derived rows). Part of the stable
  -- enrollment binding-identity key alongside (device_id owner, connector_id,
  -- local_binding_id) so distinct connector-instance kinds sharing an owner,
  -- connector, and binding name can never adopt or collide with each other's
  -- orphaned identity. Nullable for legacy rows written before this column
  -- existed; those never participate in orphan adoption (see
  -- find-orphaned-device-for-binding.sql).
  source_kind         TEXT,
  display_name        TEXT,
  status              TEXT NOT NULL DEFAULT 'active',
  last_error_json     TEXT,
  -- Heartbeat evidence persisted from device collector reports. Used by
  -- the connection-health outbox axis so the operator console can see
  -- whether a source instance is idle, actively draining, or stalled
  -- without reading device-local SQLite. Bounded values; no secrets.
  last_heartbeat_at      TEXT,
  last_heartbeat_status  TEXT,
  records_pending        INTEGER,
  outbox_diagnostics_json TEXT,
  manifest_generation    INTEGER,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  revoked_at          TEXT,
  UNIQUE(device_id, connector_id, local_binding_id),
  UNIQUE(device_id, source_instance_id),
  FOREIGN KEY(device_id) REFERENCES device_exporters(device_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_device_source_instances_device_status
  ON device_source_instances(device_id, status);

CREATE TABLE IF NOT EXISTS device_ingest_batch_outcomes (
  device_id       TEXT NOT NULL,
  batch_id        TEXT NOT NULL,
  body_hash       TEXT NOT NULL,
  source_instance_id TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL DEFAULT '',
  connector_id    TEXT NOT NULL DEFAULT '',
  batch_seq       INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL,
  http_status     INTEGER,
  response_json   TEXT,
  record_count    INTEGER NOT NULL DEFAULT 0,
  durable_prefix_count INTEGER NOT NULL DEFAULT 0,
  manifest_fingerprint TEXT NOT NULL DEFAULT '',
  semantic_capability_identity TEXT NOT NULL DEFAULT '',
  record_positions_json TEXT,
  created_at      TEXT NOT NULL,
  accepted_at     TEXT,
  CHECK (status IN ('processing', 'accepted')),
  CHECK (durable_prefix_count >= 0 AND durable_prefix_count <= record_count),
  CHECK (status <> 'accepted' OR durable_prefix_count = record_count),
  PRIMARY KEY(device_id, batch_id, body_hash),
  UNIQUE(device_id, batch_id),
  FOREIGN KEY(device_id) REFERENCES device_exporters(device_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_device_ingest_batch_outcomes_source
  ON device_ingest_batch_outcomes(device_id, source_instance_id, created_at);

CREATE TABLE IF NOT EXISTS source_webhook_events (
  source_id    TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  body_hash    TEXT NOT NULL,
  received_at  TEXT NOT NULL,
  PRIMARY KEY(source_id, event_id)
);

-- Controller dispatch receipts outlive controller_active_runs. A webhook
-- retry can therefore recover the original run handle after terminal active
-- run cleanup or a lost HTTP response, without admitting a second run.
CREATE TABLE IF NOT EXISTS source_webhook_run_receipts (
  source_id             TEXT NOT NULL,
  event_id              TEXT NOT NULL,
  body_hash             TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  owner_subject_id      TEXT NOT NULL,
  action                TEXT NOT NULL CHECK (action = 'schedule_run'),
  run_id                TEXT NOT NULL,
  trace_id              TEXT NOT NULL,
  automation_mode       TEXT,
  automation_summary    TEXT,
  started_at            TEXT NOT NULL,
  PRIMARY KEY(source_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_source_webhook_run_receipts_run
  ON source_webhook_run_receipts(run_id, connector_instance_id);

-- Outbound event subscriptions (reference-only). Each subscription is bound
-- either to a single client + grant or to a trusted owner-agent client +
-- owner subject. The persisted scope_json is an authority snapshot so
-- derivation can refuse events outside the original disclosure authority.
-- secret_hash stores a one-way digest of the per-subscription HMAC secret;
-- the raw secret is returned exactly once at create time.
CREATE TABLE IF NOT EXISTS client_event_subscriptions (
  subscription_id        TEXT PRIMARY KEY,
  authority_kind         TEXT NOT NULL DEFAULT 'client_grant',
  grant_id               TEXT,
  client_id              TEXT NOT NULL,
  subject_id             TEXT NOT NULL,
  callback_url           TEXT NOT NULL,
  secret_hash            TEXT NOT NULL,
  secret_text            TEXT NOT NULL,
  scope_json             TEXT NOT NULL,
  status                 TEXT NOT NULL,
  verification_challenge TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  disabled_at            TEXT,
  disabled_reason        TEXT,
  CHECK (status IN (
    'pending_verification',
    'active',
    'disabled',
    'disabled_failure',
    'disabled_revoked',
    'deleted'
  )),
  CHECK (authority_kind IN ('client_grant', 'trusted_owner_agent')),
  CHECK (
    (authority_kind = 'client_grant' AND grant_id IS NOT NULL)
    OR (authority_kind = 'trusted_owner_agent' AND grant_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_client_event_subscriptions_client
  ON client_event_subscriptions(client_id, status);
CREATE INDEX IF NOT EXISTS idx_client_event_subscriptions_grant
  ON client_event_subscriptions(grant_id);

CREATE TABLE IF NOT EXISTS client_event_queue (
  queue_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT NOT NULL,
  event_id        TEXT NOT NULL UNIQUE,
  event_type      TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  enqueued_at     TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,
  attempt_count   INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL,
  last_error      TEXT,
  CHECK (status IN ('pending', 'delivered', 'final_failure', 'dropped'))
);

CREATE INDEX IF NOT EXISTS idx_client_event_queue_due
  ON client_event_queue(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_client_event_queue_subscription
  ON client_event_queue(subscription_id, status);

CREATE TABLE IF NOT EXISTS client_event_attempts (
  attempt_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id         INTEGER NOT NULL,
  attempted_at     TEXT NOT NULL,
  status_code      INTEGER,
  ok               INTEGER NOT NULL DEFAULT 0,
  latency_ms       INTEGER,
  error            TEXT,
  response_snippet TEXT
);

CREATE INDEX IF NOT EXISTS idx_client_event_attempts_queue
  ON client_event_attempts(queue_id, attempt_id);

CREATE TABLE IF NOT EXISTS connector_schedules (
  connector_instance_id TEXT PRIMARY KEY,
  connector_id      TEXT NOT NULL,
  interval_seconds  INTEGER NOT NULL,
  jitter_seconds    INTEGER NOT NULL DEFAULT 0,
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  generation        TEXT NOT NULL DEFAULT '',
  owner_assisted    INTEGER NOT NULL DEFAULT 0
);

-- The deployment's durable controller identity.
--
-- Exactly one row (id = 'singleton'). Written once, on the first boot that
-- finds the table empty, and read unchanged by every boot after that.
--
-- Why this table exists: resolveControllerId used to fall back to
-- os.hostname(), which under Docker is the container ID and is fresh on
-- every "docker run". The boot reconciler only adjudicates orphans whose
-- controller_id matches its own, so after any container replacement it
-- matched nothing and every orphan from a prior container became permanently
-- non-terminal. Production accumulated 121 such runs between 2026-05 and
-- 2026-07 under 106 distinct controller ids.
--
-- Identity has to outlive the process to be an identity at all. An env var
-- would also work, but only for as long as an operator remembers to set it on
-- every container recreation -- and forgetting is silent, which is exactly how
-- the original defect went unnoticed for three months. Reading it from the
-- same database that holds the runs makes the correct value the default.
CREATE TABLE IF NOT EXISTS controller_identity (
  id            TEXT PRIMARY KEY,
  controller_id TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS controller_active_runs (
  connector_instance_id TEXT PRIMARY KEY,
  connector_id  TEXT NOT NULL,
  run_id        TEXT NOT NULL UNIQUE,
  trace_id      TEXT NOT NULL,
  scenario_id   TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  run_generation INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_controller_active_runs_run_id
  ON controller_active_runs(run_id);

CREATE TABLE IF NOT EXISTS browser_surfaces (
  surface_id       TEXT PRIMARY KEY,
  backend          TEXT NOT NULL,
  profile_key      TEXT NOT NULL,
  connector_id     TEXT NOT NULL,
  surface_subject_id TEXT,
  account_key      TEXT,
  surface_mode     TEXT,
  surface_source   TEXT,
  cdp_url          TEXT NOT NULL,
  stream_base_url  TEXT NOT NULL,
  stream_origin    TEXT,
  window_settle_endpoint TEXT,
  health           TEXT NOT NULL,
  container_id     TEXT,
  container_name   TEXT,
  profile_dir      TEXT,
  profile_volume   TEXT,
  browser_generation_hash TEXT,
  allocator_metadata_json TEXT,
  retained INTEGER CHECK (retained IS NULL OR retained IN (0, 1)),
  active_lease_id  TEXT,
  created_at       TEXT NOT NULL,
  last_used_at     TEXT NOT NULL,
  CHECK (backend IN ('neko')),
  CHECK (surface_mode IS NULL OR surface_mode IN ('static', 'dynamic')),
  CHECK (health IN ('starting', 'ready', 'unhealthy', 'stopping'))
);

CREATE INDEX IF NOT EXISTS idx_browser_surfaces_profile_health
  ON browser_surfaces(backend, profile_key, health, last_used_at);

CREATE INDEX IF NOT EXISTS idx_browser_surfaces_active_lease
  ON browser_surfaces(active_lease_id)
  WHERE active_lease_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS presentation_screen_states (
  browser_session_id TEXT PRIMARY KEY,
  surface_id         TEXT NOT NULL,
  lease_id           TEXT,
  baseline_json      TEXT NOT NULL,
  captured_at        TEXT NOT NULL,
  resolved_at        TEXT,
  resolution         TEXT CHECK (resolution IS NULL OR resolution IN ('restored', 'recycled'))
);

CREATE INDEX IF NOT EXISTS idx_presentation_screen_states_unrestored
  ON presentation_screen_states(captured_at)
  WHERE resolution IS NULL;

CREATE TABLE IF NOT EXISTS browser_surface_leases (
  lease_id        TEXT PRIMARY KEY,
  surface_id      TEXT,
  connector_id    TEXT NOT NULL,
  profile_key     TEXT NOT NULL,
  surface_subject_id TEXT,
  account_key     TEXT,
  run_id          TEXT NOT NULL,
  status          TEXT NOT NULL,
  priority_class  TEXT NOT NULL,
  requested_at    TEXT NOT NULL,
  leased_at       TEXT,
  released_at     TEXT,
  expires_at      TEXT NOT NULL,
  fencing_token   INTEGER NOT NULL,
  wait_reason     TEXT,
  schedule_generation TEXT,
  CHECK (status IN (
    'waiting_for_browser_surface',
    'starting_surface',
    'leased',
    'released',
    'expired',
    'deferred',
    'cancelled',
    'surface_failed'
  )),
  CHECK (priority_class IN ('interactive', 'background')),
  CHECK (wait_reason IS NULL OR wait_reason IN (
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
  FOREIGN KEY (surface_id) REFERENCES browser_surfaces(surface_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_leases_one_non_terminal_run
  ON browser_surface_leases(run_id)
  WHERE status NOT IN ('released', 'expired', 'deferred', 'cancelled', 'surface_failed');

CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_leases_one_active_surface
  ON browser_surface_leases(surface_id)
  WHERE surface_id IS NOT NULL AND status = 'leased';

CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_leases_one_pending_connector_profile
  ON browser_surface_leases(connector_id, profile_key, COALESCE(account_key, ''))
  WHERE status IN ('waiting_for_browser_surface', 'starting_surface');

CREATE INDEX IF NOT EXISTS idx_browser_surface_leases_non_terminal
  ON browser_surface_leases(status, priority_class, requested_at);

CREATE TABLE IF NOT EXISTS browser_surface_replacement_receipts (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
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

CREATE INDEX IF NOT EXISTS idx_browser_surface_replacement_scope_order
  ON browser_surface_replacement_receipts(connection_id, surface_subject_id, event_seq, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_browser_surface_replacement_surface_order
  ON browser_surface_replacement_receipts(surface_id, event_seq, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_replacement_one_resolution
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
CREATE INDEX IF NOT EXISTS idx_browser_surface_replacement_selection_override_batch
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
  first_event_seq INTEGER NOT NULL,
  last_event_seq INTEGER NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  revoked_at TEXT
);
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

-- Kind-neutral, run-grain durable projection. Historically scheduler-only
-- (scheduler_run_history); generalized so the general run executor writes
-- one row per run (scheduled/manual/browser/cancelled) -- see
-- openspec/changes/generalize-run-history-write-authority. completed_at
-- is nullable to hold the row created at run.started (status 'running')
-- before the terminal write finalizes it; existing scheduler-era readers
-- filter status <> 'running' so their visible output is unchanged.
CREATE TABLE IF NOT EXISTS run_history (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                     TEXT,
  connector_instance_id      TEXT NOT NULL,
  connector_id               TEXT NOT NULL,
  trigger_kind               TEXT,
  source_json                TEXT NOT NULL,
  status                     TEXT NOT NULL,
  records_emitted            INTEGER NOT NULL DEFAULT 0,
  reported_records_emitted   INTEGER,
  checkpoint_summary_json    TEXT,
  known_gaps_json            TEXT NOT NULL DEFAULT '[]',
  connector_error_json       TEXT,
  trace_id                   TEXT,
  failure_reason             TEXT,
  terminal_reason            TEXT,
  started_at                 TEXT NOT NULL,
  completed_at               TEXT,
  error                      TEXT,
  attempt                    INTEGER NOT NULL DEFAULT 1,
  facts_json                 TEXT,
  -- Provenance flag: true only for rows the SCHEDULER's own write path
  -- (server/stores/scheduler-store.ts appendRunHistory, called from
  -- runtime/scheduler/run-executor.ts) has touched. The run.started/
  -- terminal spine-event hook (server/stores/run-history-writer.ts) sets
  -- this false — it fires for every run kind, including ones that never
  -- pass through the scheduler (e.g. runtime/controller.ts runNow calling
  -- runConnector directly). Scheduler cadence/backoff readers
  -- (runtime/scheduler.ts hydratePersistence, dispatch-governor.ts
  -- evaluateBackoffDispatch) filter on this column so a run newly visible
  -- in run_history via the generalized writer does not silently start
  -- influencing scheduler backoff math — see terminal-read-architecture-
  -- fable-0730.md R7.5 and openspec/changes/
  -- generalize-run-history-write-authority.
  scheduler_managed          INTEGER NOT NULL DEFAULT 0,
  -- Run provenance: the actor_type of the run's terminal spine event
  -- (server/stores/run-history-writer.ts), e.g. 'local_device' for a run a
  -- device terminal commit recorded; 'runtime' for a row the scheduler's own
  -- append wrote (a server run by construction). NULL = not known: the row is
  -- still running, predates this column and is not yet backfilled
  -- (server/stores/run-history-actor-backfill.ts), or its run has spine events
  -- but no terminal one. Coverage reads it (server/ref-control.ts
  -- isDeviceTerminalRun); NULL on a terminal row never counts as server.
  actor_type                 TEXT
);

CREATE INDEX IF NOT EXISTS idx_run_history_connector_completed
  ON run_history(connector_id, completed_at, id);
CREATE INDEX IF NOT EXISTS idx_run_history_instance_latest
  ON run_history(connector_instance_id, (COALESCE(completed_at, started_at)) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_history_instance_inserted
  ON run_history(connector_instance_id, id DESC) WHERE status <> 'skipped';

-- run_id alone is NOT globally unique: two different connections can
-- independently mint the same run_id (Date.now()-based generators with no
-- connection-scoped entropy — confirmed live). (run_id,
-- connector_instance_id) is the real identity. See
-- openspec/changes/run-history-backfill-list-cutover.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_run_history_run_id_instance
  ON run_history(run_id, connector_instance_id) WHERE run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS scheduler_last_run_times (
  connector_instance_id TEXT PRIMARY KEY,
  connector_id       TEXT NOT NULL,
  last_run_time_ms   INTEGER NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pdpp_lifecycle_client_assertions (
  client_id TEXT NOT NULL,
  jti_digest TEXT NOT NULL,
  valid_until_seconds INTEGER NOT NULL,
  PRIMARY KEY (client_id, jti_digest)
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id                  TEXT PRIMARY KEY,
  registration_mode          TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  client_secret              TEXT,
  metadata_json              TEXT NOT NULL,
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_clients_registration_mode
  ON oauth_clients(registration_mode, created_at);

-- Operator-managed CIMD documents. Each row is a stable
-- /oauth/client-metadata/:id document that local MCP clients (Claude Code,
-- Codex) use as their client_id. Public-client only; no secrets stored here.
CREATE TABLE IF NOT EXISTS cimd_client_documents (
  document_id    TEXT PRIMARY KEY,
  owner_subject_id TEXT,
  client_name    TEXT,
  redirect_uris  TEXT NOT NULL DEFAULT '[]',
  logo_uri       TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  id                    TEXT PRIMARY KEY,
  device_code           TEXT NOT NULL UNIQUE,
  code                  TEXT UNIQUE,
  client_id             TEXT NOT NULL,
  redirect_uri          TEXT NOT NULL,
  state                 TEXT,
  code_challenge        TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'pending',
  grant_id              TEXT,
  package_id            TEXT,
  token_id              TEXT,
  created_at            TEXT NOT NULL,
  expires_at            TEXT NOT NULL,
  issued_at             TEXT,
  consumed_at           TEXT,
  issuer                TEXT,
  pushed_request_claimed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_authorization_codes_code
  ON oauth_authorization_codes(code);
CREATE INDEX IF NOT EXISTS idx_oauth_authorization_codes_client_status
  ON oauth_authorization_codes(client_id, status, expires_at);

CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  refresh_token_hash   TEXT PRIMARY KEY,
  family_id            TEXT NOT NULL,
  generation           INTEGER NOT NULL,
  parent_generation    INTEGER,
  client_id            TEXT NOT NULL,
  grant_id             TEXT,
  package_id           TEXT,
  subject_id           TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'active',
  created_at           TEXT NOT NULL,
  expires_at           TEXT,
  last_used_at         TEXT,
  superseded_at        TEXT,
  revoked_at           TEXT
);

CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_grant
  ON oauth_refresh_tokens(grant_id, status);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_client_status
  ON oauth_refresh_tokens(client_id, status, expires_at);
CREATE TABLE IF NOT EXISTS grant_packages (
  package_id        TEXT PRIMARY KEY,
  subject_id        TEXT NOT NULL,
  client_id         TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active',
  package_json      TEXT NOT NULL,
  parent_package_id TEXT,
  trace_id          TEXT,
  scenario_id       TEXT,
  created_at        TEXT NOT NULL,
  approved_at       TEXT NOT NULL,
  revoked_at        TEXT,
  FOREIGN KEY(parent_package_id) REFERENCES grant_packages(package_id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_grant_packages_client_status
  ON grant_packages(client_id, status, created_at);

CREATE TABLE IF NOT EXISTS grant_package_members (
  package_id    TEXT NOT NULL,
  grant_id      TEXT NOT NULL,
  token_id      TEXT NOT NULL,
  source_json   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  added_at      TEXT NOT NULL,
  revoked_at    TEXT,
  PRIMARY KEY(package_id, grant_id),
  FOREIGN KEY(package_id) REFERENCES grant_packages(package_id) ON DELETE CASCADE,
  FOREIGN KEY(grant_id) REFERENCES grants(grant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_grant_package_members_grant
  ON grant_package_members(grant_id, status);

CREATE TABLE IF NOT EXISTS records (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  record_key    TEXT NOT NULL,
  record_json   TEXT NOT NULL,
  emitted_at    TEXT NOT NULL,
  -- When this server first copied the record: this server's clock at the first copy (never the envelope's emitted_at), set
  -- once on insert and never updated. NULL for rows copied before the column existed.
  first_copied_at TEXT,
  -- The record's SEMANTIC time (when the thing happened): the manifest
  -- consent_time_field / cursor_field value from record_json, coerced to ISO
  -- (epoch-aware), falling back to emitted_at when no semantic field is declared
  -- or the value is missing/unparseable. Drives the Explore merged-timeline SORT
  -- (ORDER BY semantic_time DESC); pagination/membership stays anchored on the
  -- monotonic id. Never null.
  semantic_time TEXT NOT NULL DEFAULT '',
  version       INTEGER NOT NULL DEFAULT 1,
  deleted       INTEGER NOT NULL DEFAULT 0,
  deleted_at    TEXT,
  -- Set only by an owner's delete of one record: the JSON array of fields record_json kept (record-erasure.ts).
  erased_kept_fields TEXT,
  UNIQUE(connector_instance_id, stream, record_key)
);

CREATE INDEX IF NOT EXISTS idx_records_lookup
  ON records(connector_id, stream, record_key);

CREATE INDEX IF NOT EXISTS idx_records_version
  ON records(connector_id, stream, version);

-- NOTE: the keyset index for the Explore merged-timeline
-- (idx_records_semantic_time, an EXPRESSION index on
-- COALESCE(NULLIF(semantic_time,''), emitted_at) DESC, record_key DESC matching
-- the read ORDER BY so it stays index-backed before the Step-B backfill) is
-- NOT created here. The inline SCHEMA runs on a pre-existing records table whose
-- CREATE TABLE IF NOT EXISTS is a no-op, so the semantic_time column may not
-- exist yet (it is added by migrateRecordSemanticTimeColumn). Creating the index
-- here would fail with no-such-column: semantic_time. It is created in the
-- post-migration index block below, after the column is guaranteed present.

CREATE TABLE IF NOT EXISTS record_changes (
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  record_key    TEXT NOT NULL,
  version       INTEGER NOT NULL,
  record_json   TEXT,
  emitted_at    TEXT NOT NULL,
  deleted       INTEGER NOT NULL DEFAULT 0,
  deleted_at    TEXT,
  erased_kept_fields TEXT,
  PRIMARY KEY(connector_instance_id, stream, version)
);

CREATE INDEX IF NOT EXISTS idx_record_changes_record
  ON record_changes(connector_id, stream, record_key, version);

CREATE TABLE IF NOT EXISTS blobs (
  blob_id       TEXT PRIMARY KEY,
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  record_key    TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  data          BLOB
);

-- A published file owns its pieces through one small row. Publishing never rewrites the bytes.
CREATE TABLE IF NOT EXISTS blob_uploads (
  upload_id TEXT PRIMARY KEY NOT NULL,
  blob_id TEXT UNIQUE REFERENCES blobs(blob_id) ON DELETE SET NULL,
  writer_until INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blob_pieces (
  upload_id TEXT NOT NULL REFERENCES blob_uploads(upload_id),
  position INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (upload_id, position)
);
CREATE INDEX IF NOT EXISTS pending_blob_uploads ON blob_uploads(writer_until, upload_id) WHERE blob_id IS NULL;

CREATE TABLE IF NOT EXISTS dataset_summary_projection (
  projection_key TEXT PRIMARY KEY,
  summary_json   TEXT NOT NULL,
  metadata_json  TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  -- Monotonic generation counter used to fence concurrent rebuild/reconcile
  -- writers against live record/blob delta writers. Every projection write
  -- bumps the generation. A rebuild captures the post-rebuilding-mark
  -- generation and only commits its final summary when the captured value
  -- still matches; otherwise it leaves the projection stale rather than
  -- silently overwriting a concurrent delta.
  generation     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS dataset_summary_stream_projection (
  connector_id              TEXT NOT NULL,
  stream                    TEXT NOT NULL,
  record_count              INTEGER NOT NULL DEFAULT 0,
  record_json_bytes         INTEGER NOT NULL DEFAULT 0,
  earliest_ingested_at      TEXT,
  latest_ingested_at        TEXT,
  earliest_record_time      TEXT,
  latest_record_time        TEXT,
  consent_time_field        TEXT,
  dirty_record_time_bounds  INTEGER NOT NULL DEFAULT 0,
  computed_at               TEXT,
  PRIMARY KEY(connector_id, stream)
);

-- blob_bindings.json_path: either an RFC 6901 JSON Pointer naming the
-- record_json leaf the blob replaces (e.g. '/output_preview',
-- '/messages/0/content') or the reserved pseudo-path '@record' for
-- record-level bindings that aren't tied to a specific field
-- (current attachment-style writers). The CHECK constraint enforces
-- the shape — every json_path is either '@record' or starts with '/'.
-- See docs/reference/binary-content-invariant-design-brief.md §4.6.
CREATE TABLE IF NOT EXISTS blob_bindings (
  blob_id       TEXT NOT NULL,
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  record_key    TEXT NOT NULL,
  json_path     TEXT NOT NULL DEFAULT '@record',
  PRIMARY KEY(blob_id, connector_instance_id, stream, record_key, json_path),
  FOREIGN KEY(blob_id) REFERENCES blobs(blob_id),
  CHECK (json_path = '@record' OR substr(json_path, 1, 1) = '/')
);

CREATE INDEX IF NOT EXISTS idx_blob_bindings_record
  ON blob_bindings(connector_id, stream, record_key);

-- sha256 uniqueness is *implied* by the blob_id = 'blob_sha256_<hex>'
-- naming convention plus the PRIMARY KEY on blob_id. Making the
-- invariant explicit at the schema layer protects against future drift
-- where a code path might generate a non-derived blob_id.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_blobs_sha256
  ON blobs(sha256);

CREATE TABLE IF NOT EXISTS connector_state (
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  state_json    TEXT NOT NULL,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  manifest_generation INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(connector_instance_id, stream)
);

CREATE TABLE IF NOT EXISTS grant_connector_state (
  grant_id      TEXT NOT NULL,
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  state_json    TEXT NOT NULL,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  manifest_generation INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(grant_id, connector_instance_id, stream)
);

-- Opaque public read cursors hold compact metadata, never record payloads.
CREATE TABLE IF NOT EXISTS rs_opaque_cursors (
  token_digest    TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('page', 'changes_page', 'changes_since')),
  scope_digest    TEXT NOT NULL,
  context_digest  TEXT NOT NULL,
  internal_cursor TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  -- The connections (JSON array, in the order the read visits them) and stream a page cursor holds positions in.
  connector_instance_ids TEXT,
  stream          TEXT
);
CREATE INDEX IF NOT EXISTS idx_rs_opaque_cursors_expiry ON rs_opaque_cursors(expires_at);
CREATE INDEX IF NOT EXISTS idx_rs_opaque_cursors_scope ON rs_opaque_cursors(scope_digest, kind, created_at);

CREATE TABLE IF NOT EXISTS connector_detail_gaps (
  gap_id              TEXT PRIMARY KEY,
  connector_id        TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  grant_id            TEXT,
  source_json         TEXT NOT NULL,
  stream              TEXT NOT NULL,
  parent_stream       TEXT,
  record_key          TEXT,
  detail_locator_json TEXT,
  list_cursor_json    TEXT,
  scope_json          TEXT,
  reason              TEXT,
  status              TEXT NOT NULL DEFAULT 'pending',
  attempt_count       INTEGER NOT NULL DEFAULT 0,
  last_attempt_at     TEXT,
  next_attempt_after  TEXT,
  last_error_json     TEXT,
  discovered_run_id   TEXT,
  last_run_id         TEXT,
  recovered_run_id    TEXT,
  lease_run_id        TEXT,
  lease_id            TEXT,
  lease_attempted     INTEGER NOT NULL DEFAULT 0,
  lease_expires_at    TEXT,
  -- 1 = retryable, 0 = permanent source loss, NULL = legacy / unclassified.
  retryable           INTEGER,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (status IN ('pending', 'in_progress', 'recovered', 'terminal'))
);

-- NOTE: the UNIQUE identity index for connector_detail_gaps is created by
-- migrateConnectorDetailGapInstanceColumns (which always runs on init), NOT
-- here. That migration first reconciles any pre-existing locator-drift
-- duplicate rows, then builds the index — so it can never fail a UNIQUE
-- constraint over legacy duplicates. Creating the unique index in this
-- bootstrap DDL would run BEFORE that dedupe and break on such rows.
CREATE INDEX IF NOT EXISTS idx_connector_detail_gaps_pending
  ON connector_detail_gaps(connector_id, grant_id, status, stream, next_attempt_after);

-- Provider coverage-horizon/provenance disclosure. A durable, append-only,
-- reversible record of the boundary of what a source can EVER provide —
-- orthogonal to connection health (see runtime/coverage-horizon.ts): a
-- horizon never rewrites/deletes retained records and never by itself marks
-- a connection unhealthy. Each confirmation is a new row; a later
-- contradiction supersedes the prior row (superseded_at set) rather than
-- overwriting it, so provenance is never silently lost. The "current" row
-- for a connection is the one with superseded_at IS NULL, enforced by the
-- partial unique index below rather than a second table.
--
-- Scoped by (connector_instance_id, stream) so a connector can disclose a
-- horizon for one stream (e.g. GroupMe's "group-message" history boundary)
-- without claiming it for every stream the connection carries; a
-- connection-wide horizon uses stream = '*'.
CREATE TABLE IF NOT EXISTS connector_coverage_horizons (
  horizon_id             TEXT PRIMARY KEY,
  connector_instance_id  TEXT NOT NULL,
  stream                 TEXT NOT NULL DEFAULT '*',
  earliest_available     TEXT,
  confirmed_at           TEXT NOT NULL,
  basis                  TEXT NOT NULL CHECK (basis IN ('provider_stated', 'provider_confirmed', 'inferred_from_stable_boundary')),
  reason                 TEXT NOT NULL CHECK (reason IN ('provider_retention_policy', 'provider_deleted_history', 'provider_never_had_data', 'consent_window')),
  confirmed_by           TEXT NOT NULL,
  note                   TEXT,
  superseded_at          TEXT,
  superseded_by_horizon_id TEXT,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

-- At most one CURRENT (non-superseded) horizon per (connection, stream). A
-- new confirmation must supersede the old row in the same transaction before
-- inserting the new one, never leave two current rows to disagree over.
CREATE UNIQUE INDEX IF NOT EXISTS idx_connector_coverage_horizons_current
  ON connector_coverage_horizons(connector_instance_id, stream)
  WHERE superseded_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_connector_coverage_horizons_instance
  ON connector_coverage_horizons(connector_instance_id);

-- Collection Profile v0.2.0 diagnostic record per completed run (data-connectors
-- spec sections 5.10.3-5.10.4). Holds the runtime's ObservationSnapshot and
-- Diagnosis as JSON and nothing else. server/stores/connector-observation-store.ts
-- keeps at most 8 rows per connector_id, across its instances, and prunes in the
-- write transaction. recorded_seq is the store's per-connector order, never a
-- connector timestamp. Deleting a connection cascades its rows.
CREATE TABLE IF NOT EXISTS connector_observation_runs (
  connector_id          TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  run_id                TEXT NOT NULL,
  recorded_seq          INTEGER NOT NULL,
  record_version        INTEGER NOT NULL CHECK (record_version = 1),
  recorded_at           TEXT NOT NULL,
  payload_json          TEXT NOT NULL,
  PRIMARY KEY (connector_id, connector_instance_id, run_id),
  FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_connector_observation_runs_seq
  ON connector_observation_runs(connector_id, recorded_seq);

-- Cross-invocation half of STREAM_EVIDENCE rule 5 ("at most one accepted
-- STREAM_EVIDENCE per stream per run_id"): a durable record of every
-- (run_id, stream) pair this runtime has ever accepted a STREAM_EVIDENCE
-- fact for. The primary key is EXACTLY (run_id, stream) because that is the
-- exact scope spec-collection-profile.md rule 5 defines "same run" over —
-- the wire protocol's guarantee is not connector/instance-scoped, so this
-- table must not narrow it to one. connector_instance_id is carried as an
-- informational, non-key column only (operational lookups/debugging),
-- never part of the uniqueness check.
--
-- Exists because a retry path may reuse the SAME caller-chosen run_id
-- across separate runConnector invocations
-- (runtime/scheduler/run-executor.ts's buildAttemptCall), and each
-- invocation is a separate process lifetime — an in-memory guard alone
-- loses the fact on process restart, silently permitting the exact
-- duplicate this table exists to reject. See
-- server/stores/stream-evidence-run-registry-store.ts's doc comment for the
-- full argument.
--
-- No TTL/reap: a run_id remaining in this table forever is exactly what
-- correctness requires (root profile rule 5 grants no restart or age
-- exception), and growth is bounded by legitimate accepted STREAM_EVIDENCE
-- events, not request volume — the same bound the prior in-memory registry
-- already accepted as safe.
-- The claim row also carries the exact normalized terminal payload, its
-- replay identity, digest, and deterministic terminal event ID. The replay
-- identity excludes changing grant/source/connection provenance, so a retry
-- may refresh metadata while recovering the first accepted fact. The fields
-- are nullable only for legacy rows: such rows remain spent and fail closed
-- because they cannot safely be used to reconstruct evidence after a crash.
CREATE TABLE IF NOT EXISTS stream_evidence_run_registry (
  run_id                TEXT NOT NULL,
  stream                TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  payload_json          TEXT,
  replay_identity_json  TEXT,
  payload_digest        TEXT,
  event_id              TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (run_id, stream)
);

CREATE INDEX IF NOT EXISTS idx_stream_evidence_run_registry_instance
  ON stream_evidence_run_registry(connector_instance_id);

-- Consecutive runs each staged checkpoint was withheld for the same reason
-- (server/stores/checkpoint-withhold-store.ts). Scheduling state only: a
-- commit keeps the row as a tombstone (last_run_id holds a versioned run
-- ledger), and a lost row only delays a stall report.
CREATE TABLE IF NOT EXISTS connector_checkpoint_withholds (
  connector_id          TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  grant_id              TEXT NOT NULL,
  state_stream          TEXT NOT NULL,
  reason_key            TEXT NOT NULL,
  consecutive_runs      INTEGER NOT NULL CHECK(consecutive_runs >= 1),
  last_run_id           TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  PRIMARY KEY (connector_id, connector_instance_id, grant_id, state_stream)
);

-- Records a connector asked to delete and that are still stored
-- (server/stores/requested-deletion-store.ts). Keys only, never content. A
-- sync that ends completely decides about its rows; no foreign key, because a
-- rebuild of connector_instances would lose them.
CREATE TABLE IF NOT EXISTS connector_requested_deletions (
  connector_instance_id TEXT NOT NULL,
  stream                TEXT NOT NULL,
  record_key            TEXT NOT NULL,
  state                 TEXT NOT NULL CHECK(state IN ('waiting', 'held', 'approved', 'kept')),
  asked_run_id          TEXT,
  asked_run_sequence    INTEGER,
  emitted_at            TEXT NOT NULL,
  asked_at              TEXT NOT NULL,
  decided_at            TEXT,
  PRIMARY KEY (connector_instance_id, stream, record_key)
);

CREATE INDEX IF NOT EXISTS idx_connector_requested_deletions_approved
  ON connector_requested_deletions(connector_instance_id, stream, record_key) WHERE state = 'approved';

-- changes_floor: the oldest changes_since watermark whose delta can still be
-- reconstructed. History pruning advances it; see pruneRecordChangeHistory.
-- Lives on the counter row so a bulk reset (which deletes the row) clears it.
CREATE TABLE IF NOT EXISTS version_counter (
  connector_id  TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream        TEXT NOT NULL,
  max_version   INTEGER NOT NULL DEFAULT 0,
  changes_floor INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(connector_instance_id, stream)
);

-- One high per UTC day, only for kinds a sync asked to shrink. Even a
-- server predating this table removes the samples when it clears the kind.
CREATE TABLE IF NOT EXISTS connector_deletion_peaks (
  connector_instance_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  day TEXT NOT NULL,
  peak INTEGER NOT NULL,
  PRIMARY KEY (connector_instance_id, stream, day),
  FOREIGN KEY (connector_instance_id, stream) REFERENCES version_counter(connector_instance_id, stream) ON DELETE CASCADE
);

-- Durable structured attention records for the reference operator console.
-- Scoped per (connector_id, connector_instance_id) so the connector summary
-- and detail projections only see attention belonging to the connection
-- they are rendering. record_json carries the full AttentionRecord shape
-- as serialized by the runtime; the projection only needs a small subset
-- (lifecycle, axes, reason_code, action_target, etc.) plus the secret-safe
-- redaction the runtime applies at construction time.
CREATE TABLE IF NOT EXISTS connector_attention_records (
  attention_id          TEXT PRIMARY KEY,
  dedupe_key            TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  connection_id         TEXT NOT NULL,
  run_id                TEXT,
  reason_code           TEXT NOT NULL,
  lifecycle             TEXT NOT NULL,
  sensitivity           TEXT NOT NULL,
  expires_at            TEXT,
  record_json           TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  CHECK (lifecycle IN ('open', 'acknowledged', 'in_progress', 'resolved', 'expired', 'cancelled', 'superseded')),
  CHECK (sensitivity IN ('none', 'non_secret', 'secret'))
);

CREATE INDEX IF NOT EXISTS idx_connector_attention_open
  ON connector_attention_records(connector_id, connector_instance_id, lifecycle, updated_at);

CREATE INDEX IF NOT EXISTS idx_connector_attention_dedupe
  ON connector_attention_records(connector_id, connector_instance_id, dedupe_key, lifecycle);

-- spine_events.event_seq: stable monotonic logical sequence assigned at
-- append time. Disclosure-spine timeline pagination orders by event_seq
-- so the cursor contract no longer leaks SQLite rowid. The column is
-- additive; existing rows are backfilled in initDb post-schema. New
-- inserts compute event_seq via a (SELECT MAX(event_seq) + 1 FROM ...)
-- subquery inside the INSERT, which is safe under SQLite's single-writer
-- lock model. The startup backfill preserves any sequence already assigned
-- by an interleaved writer and allocates the remaining legacy rows above it.
-- Spec: openspec/changes/replace-spine-rowid-cursor-with-event-seq/specs/
--       reference-implementation-architecture/spec.md
CREATE TABLE IF NOT EXISTS spine_events (
  event_id         TEXT PRIMARY KEY,
  event_seq        INTEGER,
  event_type       TEXT NOT NULL,
  occurred_at      TEXT NOT NULL,
  recorded_at      TEXT NOT NULL,
  scenario_id      TEXT NOT NULL,
  trace_id         TEXT NOT NULL,
  actor_type       TEXT NOT NULL,
  actor_id         TEXT NOT NULL,
  subject_type     TEXT,
  subject_id       TEXT,
  object_type      TEXT NOT NULL,
  object_id        TEXT NOT NULL,
  status           TEXT NOT NULL,
  request_id       TEXT,
  grant_id         TEXT,
  run_id           TEXT,
  source_kind      TEXT,
  source_id        TEXT,
  client_id        TEXT,
  stream_id        TEXT,
  token_id         TEXT,
  interaction_id   TEXT,
  data_json        TEXT NOT NULL,
  version          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spine_events_trace
  ON spine_events(trace_id, occurred_at, recorded_at);

CREATE INDEX IF NOT EXISTS idx_spine_events_grant
  ON spine_events(grant_id, occurred_at, recorded_at);

CREATE INDEX IF NOT EXISTS idx_spine_events_client_read_time
  ON spine_events(client_id, occurred_at DESC)
  WHERE event_type = 'disclosure.served' AND client_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_spine_events_run
  ON spine_events(run_id, occurred_at, recorded_at);

-- Lexical retrieval extension — SQLite FTS5 backing for GET /v1/search.
-- One row per (connector_instance_id, stream, record_key, field) where \`field\` is
-- declared in the stream's manifest under query.search.lexical_fields.
-- Maintenance is JS-side at the record write/update/delete call sites
-- (see search.js); the manifest decides what's indexable, which triggers
-- can't see. The non-content columns are UNINDEXED to keep the FTS index
-- small and the full-text matching focused on \`text\`.
-- Spec: openspec/changes/add-lexical-retrieval-extension/specs/lexical-retrieval/spec.md
CREATE VIRTUAL TABLE IF NOT EXISTS lexical_search_index USING fts5(
  connector_id UNINDEXED,
  connector_instance_id UNINDEXED,
  stream       UNINDEXED,
  record_key   UNINDEXED,
  field        UNINDEXED,
  text,
  tokenize = 'unicode61'
);

-- Snapshots for opaque-cursor pagination on /v1/search. A snapshot freezes
-- a query's full ranked result list at first-page time so cursoring is
-- stable within a session. Snapshots have a TTL; expired snapshots make
-- the cursor return \`invalid_cursor\`, which the spec already permits.
CREATE TABLE IF NOT EXISTS lexical_search_snapshots (
  snapshot_id   TEXT PRIMARY KEY,
  query_digest  TEXT NOT NULL,
  plan_hash     TEXT NOT NULL,
  results_json  TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Per-(connector instance, stream) fingerprint of the last-rebuilt declared
-- lexical_fields set. Used by the backfill drift detector in search.js
-- to force a rebuild when the manifest changes the field set, even when
-- the field count stays the same (e.g. ['title'] -> ['selftext']). The
-- row-count heuristic alone cannot detect that case because stale rows
-- satisfy the count band.
CREATE TABLE IF NOT EXISTS lexical_search_meta (
  connector_id        TEXT NOT NULL,
  connector_instance_id TEXT NOT NULL,
  stream              TEXT NOT NULL,
  fields_fingerprint  TEXT NOT NULL,
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- The stream's records.version the lexical index is complete through
  -- (records.version is the stream-wide change sequence; deletes are
  -- tombstones). Saved in the same transaction as each page's index write so
  -- an attempt resumes where it stopped. NULL: no position saved yet, the next
  -- pass is one full pass.
  indexed_through_version INTEGER,
  PRIMARY KEY(connector_instance_id, stream)
);

-- Semantic retrieval experimental extension — drift tracking.
-- Per-(connector instance, stream) fingerprint of the last-rebuilt declared
-- semantic_fields set AND the backend identity (model_id + dimensions +
-- distance_metric) at index time. The backfill drift detector in
-- search-semantic.js compares these against the live backend on startup and
-- on every connector register/update; any disagreement flips
-- capabilities.semantic_retrieval.index_state to "stale" until a rebuild
-- restores coverage.
-- Spec: openspec/changes/add-semantic-retrieval-experimental-extension/specs/semantic-retrieval/spec.md
CREATE TABLE IF NOT EXISTS semantic_search_meta (
  connector_instance_id TEXT NOT NULL,
  connector_id        TEXT NOT NULL,
  stream              TEXT NOT NULL,
  fields_fingerprint  TEXT NOT NULL,
  model_id            TEXT NOT NULL,
  dimensions          INTEGER NOT NULL,
  distance_metric     TEXT NOT NULL,
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY(connector_instance_id, stream)
);

-- Persistent in-progress semantic backfill identity. This lets an
-- interrupted rebuild resume already-written record-field vectors when the
-- active field fingerprint and backend storage identity still match.
CREATE TABLE IF NOT EXISTS semantic_search_backfill_progress (
  connector_instance_id TEXT NOT NULL,
  connector_id        TEXT NOT NULL,
  stream              TEXT NOT NULL,
  fields_fingerprint  TEXT NOT NULL,
  model_id            TEXT NOT NULL,
  dimensions          INTEGER NOT NULL,
  distance_metric     TEXT NOT NULL,
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY(connector_instance_id, stream)
);

-- Maps logical semantic-index identity (connector_instance_id, scope_key, record_key)
-- to the vec0 rowid (sqlite-vec path only). vec0 requires an integer rowid
-- and does not support composite text PKs; this sidecar lets us upsert by
-- logical identity. Unused on the BLOB-flat fallback.
-- scope_key encodes (stream, field) as JSON.stringify([stream, field]);
-- see search-semantic.js for the helper.
CREATE TABLE IF NOT EXISTS semantic_search_rowid (
  connector_instance_id TEXT NOT NULL,
  connector_id  TEXT NOT NULL,
  scope_key     TEXT NOT NULL,
  record_key    TEXT NOT NULL,
  rowid         INTEGER NOT NULL,
  input_identity TEXT,
  PRIMARY KEY(connector_instance_id, scope_key, record_key)
);

-- BLOB-flat fallback table (used only when sqlite-vec cannot be loaded).
-- Stores embeddings as Float32Array byte BLOBs; distance is computed in JS
-- after the plan-scoped SELECT narrows to the authorized (connector_id,
-- scope_key) tuples. Same grant-safety invariants as the sqlite-vec path:
-- no unauthorized row is ever read, because the caller constructs the
-- WHERE clause from a grant-gated plan.
CREATE TABLE IF NOT EXISTS semantic_search_blob (
  connector_instance_id TEXT NOT NULL,
  connector_id  TEXT NOT NULL,
  scope_key     TEXT NOT NULL,
  record_key    TEXT NOT NULL,
  embedding     BLOB NOT NULL,
  input_identity TEXT,
  PRIMARY KEY(connector_instance_id, scope_key, record_key)
);
CREATE INDEX IF NOT EXISTS idx_semantic_search_blob_plan
  ON semantic_search_blob(connector_id, scope_key);

-- Opaque-cursor snapshots for /v1/search/semantic, parallel to
-- lexical_search_snapshots. One row per active paged search session.
-- Stale cursors (plan change, model change, rebuild) are detected in
-- search-semantic.js and return invalid_cursor; the row may persist
-- until TTL eviction.
CREATE TABLE IF NOT EXISTS semantic_search_snapshots (
  snapshot_id   TEXT PRIMARY KEY,
  query_digest  TEXT NOT NULL,
  plan_hash     TEXT NOT NULL,
  results_json  TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Retained-size read model (reference-only, owner-facing).
-- See openspec/changes/add-retained-size-read-model/ for the spec delta.
--
-- Three projection tables for three finite grains: global, connection,
-- stream. The global row carries owner-facing metadata about projection
-- freshness; connection and stream rows are bounded by the connector
-- instance/manifest, never by JSON path. All byte measures are logical
-- (UTF-8 record JSON, retained record_changes JSON, retained blob bytes).
-- Physical storage metrics are deliberately out of scope.
CREATE TABLE IF NOT EXISTS retained_size_global (
  projection_key                TEXT PRIMARY KEY,
  current_record_json_bytes     INTEGER NOT NULL DEFAULT 0,
  record_history_json_bytes     INTEGER NOT NULL DEFAULT 0,
  blob_bytes                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_payload_bytes INTEGER NOT NULL DEFAULT 0,
  record_count                  INTEGER NOT NULL DEFAULT 0,
  record_history_count          INTEGER NOT NULL DEFAULT 0,
  blob_count                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_count       INTEGER NOT NULL DEFAULT 0,
  -- 1 means a write happened that the projection could not safely
  -- incrementally apply (e.g. a bulk delete). Hot reads must surface this
  -- as 'stale' rather than presenting the row as fresh truth.
  dirty                         INTEGER NOT NULL DEFAULT 1,
  computed_at                   TEXT,
  -- JSON metadata: { state, stale_since, rebuild_status, last_error }.
  -- Same shape as dataset_summary_projection.metadata_json so the
  -- existing dashboard surface stays consistent.
  metadata_json                 TEXT
);

CREATE TABLE IF NOT EXISTS retained_size_connection (
  connector_instance_id         TEXT NOT NULL,
  connector_id                  TEXT NOT NULL,
  current_record_json_bytes     INTEGER NOT NULL DEFAULT 0,
  record_history_json_bytes     INTEGER NOT NULL DEFAULT 0,
  blob_bytes                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_payload_bytes INTEGER NOT NULL DEFAULT 0,
  record_count                  INTEGER NOT NULL DEFAULT 0,
  record_history_count          INTEGER NOT NULL DEFAULT 0,
  blob_count                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_count       INTEGER NOT NULL DEFAULT 0,
  dirty                         INTEGER NOT NULL DEFAULT 1,
  computed_at                   TEXT,
  measured_at                   TEXT,
  measured_bytes                INTEGER,
  -- The row's generation when measured_at/measured_bytes were published. A later write moves generation past it.
  measured_generation           INTEGER NOT NULL DEFAULT 0,
  -- Bytes of the blob rows this connection stored, each blob once (blob_bytes above counts a blob once per record
  -- bound to it). A person's total storage sums this column.
  blob_owned_bytes              INTEGER NOT NULL DEFAULT 0,
  -- Bumped by every write to the row; a refresh publishes only if it is unchanged since the refresh read it.
  generation                    INTEGER NOT NULL DEFAULT 0,
  -- 1 once every stream the connection holds anything in has a stream row. A row a write creates starts at 0:
  -- it knows only the stream that write touched, so the connection is not fresh until a refresh has seeded the rest.
  initialised                   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(connector_instance_id)
);
CREATE INDEX IF NOT EXISTS idx_retained_size_connection_connector
  ON retained_size_connection(connector_id);

CREATE TABLE IF NOT EXISTS retained_size_stream (
  connector_instance_id         TEXT NOT NULL,
  connector_id                  TEXT NOT NULL,
  stream                        TEXT NOT NULL,
  current_record_json_bytes     INTEGER NOT NULL DEFAULT 0,
  record_history_json_bytes     INTEGER NOT NULL DEFAULT 0,
  blob_bytes                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_payload_bytes INTEGER NOT NULL DEFAULT 0,
  record_count                  INTEGER NOT NULL DEFAULT 0,
  record_history_count          INTEGER NOT NULL DEFAULT 0,
  blob_count                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_count       INTEGER NOT NULL DEFAULT 0,
  dirty                         INTEGER NOT NULL DEFAULT 1,
  computed_at                   TEXT,
  -- When the stream's records were taken in, and the time range of its manifest consent_time_field.
  earliest_ingested_at          TEXT,
  latest_ingested_at            TEXT,
  earliest_record_time          TEXT,
  latest_record_time            TEXT,
  consent_time_field            TEXT,
  -- 1 when a record write may have moved the bounds above since they were last computed.
  bounds_dirty                  INTEGER NOT NULL DEFAULT 1,
  -- Bumped by every write to the row; a refresh publishes only if it is unchanged since the refresh read it.
  generation                    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(connector_instance_id, stream)
);

CREATE TABLE IF NOT EXISTS retained_size_record_family (
  connector_instance_id         TEXT NOT NULL,
  connector_id                  TEXT NOT NULL,
  stream                        TEXT NOT NULL,
  record_family                 TEXT NOT NULL,
  current_record_json_bytes     INTEGER NOT NULL DEFAULT 0,
  record_history_json_bytes     INTEGER NOT NULL DEFAULT 0,
  blob_bytes                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_payload_bytes INTEGER NOT NULL DEFAULT 0,
  record_count                  INTEGER NOT NULL DEFAULT 0,
  record_history_count          INTEGER NOT NULL DEFAULT 0,
  blob_count                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_count       INTEGER NOT NULL DEFAULT 0,
  dirty                         INTEGER NOT NULL DEFAULT 1,
  computed_at                   TEXT,
  PRIMARY KEY(connector_instance_id, stream, record_family)
);

-- One row. A full rebuild replaces every row it measures, so the row generations restart; this counter does not.
-- A refresh pass reads it before it reads anything and publishes only if it is unchanged, so a pass that began
-- before a rebuild can never publish into the rows the rebuild wrote.
CREATE TABLE IF NOT EXISTS retained_size_epoch (
  id    INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS retained_size_top_rows (
  scope                         TEXT NOT NULL,
  measure                       TEXT NOT NULL,
  rank                          INTEGER NOT NULL,
  grain_key                     TEXT NOT NULL,
  connector_instance_id         TEXT,
  connector_id                  TEXT,
  stream                        TEXT,
  record_key                    TEXT,
  blob_id                       TEXT,
  current_record_json_bytes     INTEGER NOT NULL DEFAULT 0,
  record_history_json_bytes     INTEGER NOT NULL DEFAULT 0,
  blob_bytes                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_payload_bytes INTEGER NOT NULL DEFAULT 0,
  total_retained_bytes          INTEGER NOT NULL DEFAULT 0,
  record_count                  INTEGER NOT NULL DEFAULT 0,
  record_history_count          INTEGER NOT NULL DEFAULT 0,
  blob_count                    INTEGER NOT NULL DEFAULT 0,
  record_rejection_count       INTEGER NOT NULL DEFAULT 0,
  dirty                         INTEGER NOT NULL DEFAULT 1,
  computed_at                   TEXT,
  metadata_json                 TEXT,
  PRIMARY KEY(scope, measure, rank)
);
CREATE INDEX IF NOT EXISTS idx_retained_size_top_rows_lookup
  ON retained_size_top_rows(scope, measure, total_retained_bytes DESC, rank ASC);

-- Connector-summary evidence read model (reference-only, owner-facing).
-- See openspec/changes/maintain-connector-summary-read-model/ for the spec
-- delta. One maintained row per connection carrying DURABLE evidence only:
-- identity + lifecycle (connector_id, display_name, status, source_kind,
-- revoked_at) and durable counts/freshness evidence (total_records,
-- stream_count, last_record_updated_at). Time-relative
-- and runtime-relative synthesis (freshness, connection_health,
-- collection_report, rendered_verdict, next_action) is NEVER persisted here;
-- it is computed on read so a cached verdict can never go dishonest.
CREATE TABLE IF NOT EXISTS connector_summary_evidence (
  connector_instance_id         TEXT PRIMARY KEY,
  connector_id                  TEXT NOT NULL,
  display_name                  TEXT NOT NULL DEFAULT '',
  status                        TEXT,
  source_kind                   TEXT,
  revoked_at                    TEXT,
  total_records                 INTEGER NOT NULL DEFAULT 0,
  stream_count                  INTEGER NOT NULL DEFAULT 0,
  last_record_updated_at        TEXT,
  stream_records_json           TEXT NOT NULL DEFAULT '[]',
  retained_bytes_json           TEXT NOT NULL DEFAULT '{"record_json_bytes":0,"record_changes_json_bytes":0,"blob_bytes":0,"total_bytes":0}',
  total_retained_bytes          INTEGER NOT NULL DEFAULT 0,
  -- 1 means a mutation/ingest/run-lifecycle change happened that the
  -- maintained evidence has not yet absorbed. Reads must surface this as
  -- 'stale' rather than presenting the row as fresh truth.
  dirty                         INTEGER NOT NULL DEFAULT 1,
  computed_at                   TEXT,
  -- Advisory monotonic seq of the event that last dirtied this row. Never
  -- load-bearing for correctness; aids reconcile freshness diagnostics.
  source_event_seq              INTEGER,
  -- Honesty envelope: 'fresh' | 'stale' | 'rebuilding' | 'failed' | 'unknown'.
  state                         TEXT NOT NULL DEFAULT 'rebuilding',
  -- Sanitized last error (credentials redacted, bounded length).
  last_error                    TEXT,
  -- Opaque compare-and-set revision for publishers of the terminal owner
  -- LIST projection. Every canonical rebuild/reconcile or dirty transition
  -- advances it, so a payload derived from an older bounded read cannot
  -- publish after the row has moved on.
  canonical_evidence_revision   INTEGER NOT NULL DEFAULT 0,
  -- Nullable only for legacy rows. A NULL receipt is immediately stale and is
  -- repaired with the first successful source-revision-aware build.
  source_revision               INTEGER,
  -- Durable connection-scoped declaration identity. This is the only
  -- eligibility boundary for terminal, coverage, and heartbeat proof.
  manifest_generation INTEGER NOT NULL DEFAULT 0,
  -- Terminal-gate revision (2026-07-29): the last-observed
  -- connector_schedules.updated_at this row's schedule-derived evidence
  -- was computed against -- 'absent' (a sentinel, not NULL, so "no schedule
  -- row" is distinguishable from "never observed") when no schedule exists.
  -- Compared against the live value on every discovery pass (maintenance
  -- sweep only, never on read) so a schedule pause/resume/delete/upsert
  -- whose best-effort dirty marker was lost is still caught and repaired --
  -- connector_schedules.updated_at is written atomically with every
  -- schedule mutation on both backends, making it a durable repair receipt
  -- with no new outbox table required. See classifyCandidate's
  -- schedule_mismatch reason in connector-summary-evidence-engine.ts.
  schedule_checkpoint TEXT NOT NULL DEFAULT 'unobserved',
  -- Terminal-gate revision (2026-07-29): the last-observed
  -- MAX(spine_events.event_seq) (unfiltered by event_type, unlike the
  -- existing stream_facts_event_seq/terminal-only checkpoint above) for
  -- this connection -- catches a run-lifecycle event (e.g. run.started)
  -- whose best-effort dirty marker was lost, using the spine's own
  -- already-durable, atomically-assigned sequence as the repair receipt.
  run_lifecycle_event_seq INTEGER,
  -- Why the owner LIST-item projection is a reason code and nothing else:
  -- the payload columns (_json, _state, _computed_at) were removed
  -- 2026-08-28. _state was only ever written 'stale', so the read that served
  -- the payload (state = 'current') could never be true; the JSON was written
  -- on every repair and never read back. This reason code is the part owners
  -- actually see, so it stays.
  list_summary_projection_reason_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_connector_summary_evidence_connector
  ON connector_summary_evidence(connector_id);

-- Completion receipt for data migrations that rewrite rows. Mirrors the
-- Postgres table installed by server/postgres-migration-ledger.ts; see that
-- module for the semantics of each column and why completion may never be
-- inferred from the data.
--
-- Here most writers are single passes at start that need a receipt but no
-- resume cursor. The exception is the rewrite of token names in history
-- (stores/history-token-upgrade-store.ts), which runs in batches after the
-- server answers and saves its position. The local-device canonicalization
-- (migrateLocalDeviceConnectorInstances below) writes none, deliberately: it
-- is a synchronous single-file transaction whose cost profile is not the one
-- the Postgres ledger exists to bound -- there is no pre-listen multi-GB index
-- scan and no 503 window to protect. The table keeps the two backends'
-- schemas at parity (backup-table-policy.ts's parity invariant, proven by
-- test/backup-table-inventory.test.ts).
CREATE TABLE IF NOT EXISTS storage_migration_ledger (
  migration_id      TEXT PRIMARY KEY,
  status            TEXT NOT NULL CHECK(status IN ('pending', 'running', 'complete', 'blocked')),
  cursor            TEXT,
  lease_owner       TEXT,
  lease_expires_at  TEXT,
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  changed_rows      INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  started_at        TEXT,
  updated_at        TEXT NOT NULL,
  completed_at      TEXT
);

-- Runtime-observed provider-invalidation proofs: one row per failed run whose
-- last top-level navigation matched the connector's declared sign-in URL
-- pattern. repaired_at is the replay-suppression record for that proof key.
-- seq is the runtime-assigned recording order; it, not the wall-clock
-- observed_at, decides which proof is current.
CREATE TABLE IF NOT EXISTS provider_invalidation_proofs (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  run_id        TEXT NOT NULL,
  provider      TEXT NOT NULL,
  observed_at   TEXT NOT NULL,
  repaired_at   TEXT,
  UNIQUE (connection_id, run_id),
  FOREIGN KEY(connection_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
);

-- Durable scheduling cursors for bounded, periodic maintenance sweeps
-- (name-keyed, one row per stage). Not evidence, not owner-visible data.
CREATE TABLE IF NOT EXISTS connector_maintenance_cursor (
  name                         TEXT PRIMARY KEY CHECK(name IN ('connector_summary_evidence', 'run_history_backfill')),
  resume_after_id              TEXT,
  updated_at                   TEXT NOT NULL,
  generation                   INTEGER NOT NULL DEFAULT 0,
  lease_token                  TEXT,
  lease_expires_at             TEXT
);

-- Durable per-connection resume state for a canonical-count repair scan that
-- could not finish inside one bounded admission (a "whale" connection with
-- millions of live records). Keyed by connector_instance_id, NOT by name
-- like connector_maintenance_cursor above -- that table models fleet-wide
-- sweep cursors, a different resource; this one is scoped to exactly the
-- connection whose own repair is too large for a single statement_timeout
-- admission. Scheduling/accumulation state only, never evidence about the
-- owner's data: a row here asserts nothing until the scan completes and
-- buildRepairedRow's normal upsert publishes it. SQLite has no
-- statement_timeout to bound against, so this table is exercised by tests
-- (a chunked scan still shares the one accumulation function both backends
-- use) but stays empty in production on this backend -- a repair always
-- completes in the single call that starts it.
CREATE TABLE IF NOT EXISTS connector_summary_evidence_repair_chunk (
  connector_instance_id        TEXT PRIMARY KEY,
  resume_after_id              INTEGER,
  accumulator_json             TEXT NOT NULL,
  -- The source_revision observed while this boundary was advanced. It is a
  -- diagnostic/final-publication receipt, not resume eligibility: records
  -- triggers invalidate the chunk only when a mutation touches its proven
  -- id prefix, so an append above resume_after_id remains resumable.
  source_revision               TEXT NOT NULL,
  started_at                   TEXT NOT NULL,
  updated_at                   TEXT NOT NULL,
  -- The next page limit to try after a statement_timeout. This is scheduling
  -- state for a resumable scan, not evidence; NULL on a legacy row means the
  -- scan starts with the default limit and learns on its first cancellation.
  page_size                    INTEGER
);

-- Explicit provenance for a rejected write against this exact manifest
-- generation. Retained rows never imply this state by themselves.
CREATE TABLE IF NOT EXISTS manifest_write_violations (
  connector_instance_id TEXT NOT NULL,
  stream                TEXT NOT NULL,
  manifest_generation   INTEGER NOT NULL,
  provenance            TEXT NOT NULL,
  observed_at           TEXT NOT NULL,
  PRIMARY KEY(connector_instance_id, stream, manifest_generation)
);

-- Scope-keyed (never per-record) dirty flag for lexical+semantic derived
-- index maintenance, mirroring retained_size_stream's dirty-flag shape
-- (db.ts:1770-1783) at the SAME (connector_instance_id, stream) grain the
-- lexical/semantic drift-check backfills already key on. Set to dirty=1
-- INSIDE the same durable write transaction as the record mutation that
-- caused it (ingestSqliteRecord/postgresIngestRecord) -- unlike the
-- best-effort post-commit connector-summary marker, this flag has no
-- independent future re-trigger if a scope receives no further writes, so
-- the same-transaction write is required, not optional (see
-- record-index-dirty-store.ts). Cleared (dirty=0) only after a reconcile
-- pass proves the lexical+semantic drift-checks for this scope both report
-- in-sync. A present dirty=1 row is a hint to re-check, not proof of actual
-- drift -- the passes themselves (search.ts backfillLexicalStream,
-- search-semantic.ts updateSemanticIndexForStream)
-- remain the source of truth for whether a rebuild is actually needed.
-- attempts/next_attempt_at implement backoff-based starvation avoidance: a
-- scope that fails reconcile repeatedly must not occupy the front of the
-- oldest-first queue forever (its marked_at never changes on failure,
-- unlike a genuinely re-dirtied scope). Each failure increments attempts
-- and pushes next_attempt_at forward by an exponential-ish delay; the
-- listing query excludes rows still in backoff, so a permanently-failing
-- scope rotates out of contention and a later healthy scope can take its
-- page slot, while the failing scope still gets retried periodically.
-- revision is a monotonic per-scope generation counter, atomically
-- incremented by every changed mark and explicit park/rearm (revision =
-- revision + 1 in the SAME statement, same idiom as
-- connector_instances.manifest_generation).
-- A reconcile's clear is CAS'd on the revision value it read when it
-- listed the scope, NOT on marked_at: two durable marks issued within
-- the same millisecond receive the identical ISO marked_at string (no
-- guaranteed sub-millisecond monotonicity), so a marked_at-only CAS can
-- silently pass even though a concurrent write re-dirtied the scope after
-- the reconcile's read -- revision cannot collide, because every ingest or
-- operator control advances it and the clear demands an exact match.
-- marked_at is kept for queue ordering (oldest-first) and operator-facing
-- diagnostics ONLY; it is no longer part of any correctness-bearing check.
CREATE TABLE IF NOT EXISTS search_index_dirty (
  connector_instance_id TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  stream                TEXT NOT NULL,
  dirty                 INTEGER NOT NULL DEFAULT 1,
  needs_full_check      INTEGER NOT NULL DEFAULT 0,
  marked_at             TEXT NOT NULL,
  revision              INTEGER NOT NULL DEFAULT 0,
  reconciled_at         TEXT,
  last_error            TEXT,
  attempts              INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       TEXT,
  -- 0 automatic retry state; 1 explicit operator park. Never NULL: a NULL
  -- (a delay from before this column) is reclassified to 0 at every boot.
  operator_parked       INTEGER DEFAULT 0,
  PRIMARY KEY(connector_instance_id, stream)
);
CREATE INDEX IF NOT EXISTS idx_search_index_dirty_pending
  ON search_index_dirty(dirty);

-- Pending re-derivation of manifest-derived record columns for one stream of
-- one connection, queued with a manifest publication; deleted once done.
CREATE TABLE IF NOT EXISTS record_derived_repair_pending (
  connector_instance_id TEXT NOT NULL,
  connector_id          TEXT NOT NULL,
  stream                TEXT NOT NULL,
  job_id                TEXT NOT NULL,
  after_record_key      TEXT,
  marked_at             TEXT NOT NULL,
  attempts              INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       TEXT,
  last_error            TEXT,
  PRIMARY KEY(connector_instance_id, stream)
);

-- Deployment-scoped provider app config (e.g. a shared OAuth client
-- id/secret), keyed generically by (identity_group, logical_key) -- never
-- by an env-var literal. sealed_value is ALWAYS the AES-256-GCM token from
-- credential-encryption.js, for every entry -- there is no plaintext path
-- here, even for a non-secret entry (e.g. a client id). The
-- manifest-declared 'secret' flag is read only by the caller (to decide
-- masked-vs-visible display), never by this table. See
-- provider-app-config-store.ts.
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
`;

/** Test seam: called with the text of every statement the server prepares (the first time it prepares it). */
let sqlitePrepareObserver: ((text: string) => void) | null = null;
export function __setSqlitePrepareObserverForTest(observer: typeof sqlitePrepareObserver): void {
  sqlitePrepareObserver = observer;
}

/**
 * Wrap a `better-sqlite3` Database so `db.prepare(text)` returns a cached
 * Statement keyed on the SQL text. Other methods (exec, pragma, transaction,
 * close, inTransaction, etc.) pass through to the underlying instance.
 *
 * We install this via a Proxy so callers keep using the standard Database
 * API — no new methods to learn.
 */
function withCachedPrepare(raw: SqliteDatabase): DatabaseHandle {
  const cache = new Map<string, SqliteStatement>();
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (text: string): SqliteStatement => {
          let stmt = cache.get(text);
          if (!stmt) {
            sqlitePrepareObserver?.(text);
            stmt = target.prepare(text) as unknown as SqliteStatement;
            cache.set(text, stmt);
          }
          return stmt;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as DatabaseHandle;
}

/**
 * Try to load the `sqlite-vec` extension into `raw`. Returns:
 *   - 'sqlite-vec' if the extension loaded and vec_version() responds
 *   - 'blob-flat'  if loading failed for any reason (platform binary
 *                  missing, locked-down environment, etc.)
 *
 * The returned kind is stamped onto the wrapped db as `db.vectorIndexKind`
 * so `search-semantic.js` can select the matching `VectorIndex` backend
 * without re-probing. Both backends are persistent and expose the same
 * interface; the sqlite-vec path is strongly preferred (native SIMD,
 * in-index scope_key filtering), and the blob-flat fallback exists so
 * the reference still ships the extension on environments where the
 * sqlite-vec binary can't load.
 *
 * Spec: openspec/changes/implement-semantic-retrieval-experimental-extension/
 *       specs/reference-implementation-architecture/spec.md
 *       ("The reference's default semantic index SHALL persist across
 *        process restarts")
 */
function addColumnIfMissing(raw: SqliteDatabase, table: string, column: string, type: string): boolean {
  const cols = raw.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((c) => c.name === column)) {
    return false;
  }
  raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  return true;
}

function rekeyRecordRejectionReplayKeys(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  const rows = raw
    .prepare(
      `SELECT receipt_id, owner_subject_id, connector_instance_id, stream, payload, reason_code
         FROM record_rejections
        WHERE rejection_generation <> ?`
    )
    .all<{
      connector_instance_id: string;
      owner_subject_id: string;
      payload: Buffer;
      reason_code: string;
      receipt_id: string;
      stream: string;
    }>(RECORD_REJECTION_GENERATION);
  const update = raw.prepare(
    "UPDATE record_rejections SET replay_key = ?, rejection_generation = ? WHERE receipt_id = ?"
  );
  for (const row of rows) {
    update.run(
      recordRejectionReplayKey({
        connectorInstanceId: row.connector_instance_id,
        ownerSubjectId: row.owner_subject_id,
        payload: row.payload,
        reasonCode: row.reason_code,
        stream: row.stream,
      }),
      RECORD_REJECTION_GENERATION,
      row.receipt_id
    );
  }
}

/**
 * Links made before they carried a client id keep none. Nothing stored says which client made them (a person taken out
 * while the household changed client and put back looks like one never taken out), so each is proven later, by its
 * person signing in through the service under the active client.
 */
function migratePeopleOidcIdentityClient(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "people_oidc_identities", "client_id", "TEXT");
}

/**
 * Approvals that were waiting when this column arrived have no recorded issuer; answering them falls back to the
 * issuer of the request that finishes them, as before.
 */
function migrateOAuthAuthorizationCodeIssuer(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "oauth_authorization_codes", "issuer", "TEXT");
  // A pushed authorization request's request_uri is usable once at the authorization endpoint; this marks the use.
  addColumnIfMissing(raw, "oauth_authorization_codes", "pushed_request_claimed_at", "TEXT");
}

/** When this server got each deletion report; a report stored before these columns has no such time. */
function migrateGrantLifecycleReportTimes(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "pdpp_lifecycle_grants", "receipt_recorded_at", "TEXT");
  addColumnIfMissing(raw, "pdpp_lifecycle_grants", "completed_recorded_at", "TEXT");
  // Who ended the grant. A grant that ended before this column has no recorded cause.
  addColumnIfMissing(raw, "pdpp_lifecycle_grants", "ended_by", "TEXT CHECK (ended_by IN ('owner', 'client', 'server'))");
  // Why this server ended it. An earlier server ending has no recorded reason.
  addColumnIfMissing(raw, "pdpp_lifecycle_grants", "ended_reason", "TEXT CHECK (ended_reason IN ('client_security_changed', 'person_access_ended', 'approval_not_completed'))");
  // When the owner answered that the app may keep the data. A deletion instruction, now or later, takes its place.
  addColumnIfMissing(raw, "pdpp_lifecycle_grants", "owner_kept_at", "TEXT");
}

function migrateRecordRejectionBytePayload(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  raw.transaction(() => {
    addColumnIfMissing(raw, "record_rejection_quota", "pending_receipt_count", "INTEGER NOT NULL DEFAULT 0");
    const columns = raw.prepare("PRAGMA table_info(record_rejections)").all<{ name: string }>();
    const hasPayloadText = columns.some((column) => column.name === "payload_text");
    const hasPayload = columns.some((column) => column.name === "payload");
    const hasGeneration = columns.some((column) => column.name === "rejection_generation");
    addColumnIfMissing(raw, "record_rejections", "first_run_id", "TEXT");
    addColumnIfMissing(raw, "record_rejections", "latest_run_id", "TEXT");
    addColumnIfMissing(raw, "record_rejections", "accepted_run_id", "TEXT");
    addColumnIfMissing(raw, "record_rejections", "accepted_record_key", "TEXT");
    addColumnIfMissing(raw, "record_rejections", "accepted_at", "TEXT");
    raw.exec(`
      UPDATE record_rejections
         SET first_run_id = COALESCE(first_run_id, run_id),
             latest_run_id = COALESCE(latest_run_id, run_id)
       WHERE first_run_id IS NULL OR latest_run_id IS NULL
    `);
    if (!hasGeneration) {
      addColumnIfMissing(
        raw,
        "record_rejections",
        "rejection_generation",
        "TEXT NOT NULL DEFAULT 'record-rejection-v1'"
      );
    }
    if (hasPayloadText && hasPayload) {
      raw.exec(`
        UPDATE record_rejections
           SET payload = COALESCE(payload, CAST(payload_text AS BLOB));
        ALTER TABLE record_rejections DROP COLUMN payload_text;
      `);
    } else if (hasPayloadText) {
      raw.exec("DROP TABLE IF EXISTS record_rejections_text_payload");
      raw.exec(`
        ALTER TABLE record_rejections RENAME TO record_rejections_text_payload;
    CREATE TABLE record_rejections (
      receipt_id            TEXT PRIMARY KEY,
      owner_subject_id      TEXT NOT NULL,
      connector_instance_id TEXT NOT NULL,
      connector_id          TEXT NOT NULL,
      stream                TEXT NOT NULL,
      run_id                TEXT,
      first_input_index     INTEGER NOT NULL CHECK (first_input_index >= 0),
      latest_input_index    INTEGER NOT NULL CHECK (latest_input_index >= 0),
      first_run_id          TEXT,
      latest_run_id         TEXT,
      reason_code           TEXT NOT NULL,
      payload               BLOB NOT NULL,
      payload_sha256        TEXT NOT NULL,
      payload_bytes         INTEGER NOT NULL CHECK (payload_bytes >= 0),
      rejection_generation  TEXT NOT NULL DEFAULT 'record-rejection-v1',
      replay_key            TEXT NOT NULL UNIQUE,
      replay_count          INTEGER NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
      status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stale_after_acceptance')),
      accepted_run_id       TEXT,
      accepted_record_key   TEXT,
      accepted_at           TEXT,
      created_at            TEXT NOT NULL,
      last_seen_at          TEXT NOT NULL,
      FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
      FOREIGN KEY(owner_subject_id) REFERENCES record_rejection_quota(owner_subject_id) ON DELETE RESTRICT
    );
      `);
      const payloadExpression = hasPayload
        ? "COALESCE(payload, CAST(payload_text AS BLOB))"
        : "CAST(payload_text AS BLOB)";
      raw.exec(`
    INSERT INTO record_rejections(
      receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
      first_input_index, latest_input_index, first_run_id, latest_run_id, reason_code, payload, payload_sha256,
      payload_bytes, rejection_generation, replay_key, replay_count, status, accepted_run_id, accepted_record_key,
      accepted_at, created_at, last_seen_at
    )
    SELECT receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
           first_input_index, latest_input_index, run_id, run_id, reason_code, ${payloadExpression}, payload_sha256,
           payload_bytes, 'record-rejection-v1', replay_key, replay_count, status, NULL, NULL,
           NULL, created_at, last_seen_at
      FROM record_rejections_text_payload;
    DROP TABLE record_rejections_text_payload;
    CREATE INDEX IF NOT EXISTS idx_record_rejections_connection_page
      ON record_rejections(owner_subject_id, connector_instance_id, created_at, receipt_id);
    CREATE INDEX IF NOT EXISTS idx_record_rejections_connection_receipt
      ON record_rejections(owner_subject_id, connector_instance_id, receipt_id);
      `);
    }
    const recordRejectionsSql =
      raw
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'record_rejections'")
        .get<{ sql?: string }>()?.sql ?? "";
    if (recordRejectionsSql.includes("CHECK (status = 'pending')")) {
      raw.exec("DROP TABLE IF EXISTS record_rejections_lifecycle_migration");
      raw.exec(`
        ALTER TABLE record_rejections RENAME TO record_rejections_lifecycle_migration;
        CREATE TABLE record_rejections (
          receipt_id            TEXT PRIMARY KEY,
          owner_subject_id      TEXT NOT NULL,
          connector_instance_id TEXT NOT NULL,
          connector_id          TEXT NOT NULL,
          stream                TEXT NOT NULL,
          run_id                TEXT,
          first_input_index     INTEGER NOT NULL CHECK (first_input_index >= 0),
          latest_input_index    INTEGER NOT NULL CHECK (latest_input_index >= 0),
          first_run_id          TEXT,
          latest_run_id         TEXT,
          reason_code           TEXT NOT NULL,
          payload               BLOB NOT NULL,
          payload_sha256        TEXT NOT NULL,
          payload_bytes         INTEGER NOT NULL CHECK (payload_bytes >= 0),
          rejection_generation  TEXT NOT NULL DEFAULT 'record-rejection-v1',
          replay_key            TEXT NOT NULL UNIQUE,
          replay_count          INTEGER NOT NULL DEFAULT 0 CHECK (replay_count >= 0),
          status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stale_after_acceptance')),
          accepted_run_id       TEXT,
          accepted_record_key   TEXT,
          accepted_at           TEXT,
          created_at            TEXT NOT NULL,
          last_seen_at          TEXT NOT NULL,
          FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
          FOREIGN KEY(owner_subject_id) REFERENCES record_rejection_quota(owner_subject_id) ON DELETE RESTRICT
        );
        INSERT INTO record_rejections(
          receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
          first_input_index, latest_input_index, first_run_id, latest_run_id, reason_code, payload, payload_sha256,
          payload_bytes, rejection_generation, replay_key, replay_count, status, accepted_run_id, accepted_record_key,
          accepted_at, created_at, last_seen_at
        )
        SELECT receipt_id, owner_subject_id, connector_instance_id, connector_id, stream, run_id,
               first_input_index, latest_input_index, first_run_id, latest_run_id, reason_code, payload, payload_sha256,
               payload_bytes, rejection_generation, replay_key, replay_count, status, accepted_run_id, accepted_record_key,
               accepted_at, created_at, last_seen_at
          FROM record_rejections_lifecycle_migration;
        DROP TABLE record_rejections_lifecycle_migration;
        CREATE INDEX IF NOT EXISTS idx_record_rejections_connection_page
          ON record_rejections(owner_subject_id, connector_instance_id, created_at, receipt_id);
        CREATE INDEX IF NOT EXISTS idx_record_rejections_connection_receipt
          ON record_rejections(owner_subject_id, connector_instance_id, receipt_id);
      `);
    }
    raw.exec(`
    UPDATE record_rejection_quota
       SET pending_payload_bytes = (
           SELECT COALESCE(SUM(payload_bytes), 0) FROM record_rejections
            WHERE record_rejections.owner_subject_id = record_rejection_quota.owner_subject_id
       ),
           pending_receipt_count = (
          SELECT COUNT(*) FROM record_rejections
           WHERE record_rejections.owner_subject_id = record_rejection_quota.owner_subject_id
       )
     WHERE pending_payload_bytes <> (
           SELECT COALESCE(SUM(payload_bytes), 0) FROM record_rejections
            WHERE record_rejections.owner_subject_id = record_rejection_quota.owner_subject_id
        )
        OR pending_receipt_count <> (
           SELECT COUNT(*) FROM record_rejections
            WHERE record_rejections.owner_subject_id = record_rejection_quota.owner_subject_id
        )
  `);
    rekeyRecordRejectionReplayKeys(scope, raw);
  }).immediate();
}

function testOnlySourceRevisionInstallationLockMarker(): void {
  const markerPath = process.env.PDPP_TEST_SOURCE_REVISION_INSTALL_LOCK_PATH;
  if (!markerPath) {
    return;
  }
  writeFileSync(markerPath, `${process.pid}\n`, "utf8");
}

function migrateDeviceIngestBatchOutcomes(raw: SqliteDatabase): void {
  const columns = raw.prepare("PRAGMA table_info(device_ingest_batch_outcomes)").all();
  const needsRebuild = !columns.some((column) => column.name === "accepted_at");
  if (!needsRebuild) {
    addColumnIfMissing(raw, "device_ingest_batch_outcomes", "manifest_fingerprint", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(raw, "device_ingest_batch_outcomes", "semantic_capability_identity", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(raw, "device_ingest_batch_outcomes", "record_positions_json", "TEXT");
    return;
  }
  raw.exec(`
    ALTER TABLE device_ingest_batch_outcomes RENAME TO device_ingest_batch_outcomes_legacy;
    CREATE TABLE device_ingest_batch_outcomes (
      device_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      source_instance_id TEXT NOT NULL,
      connector_instance_id TEXT NOT NULL DEFAULT '',
      connector_id TEXT NOT NULL DEFAULT '',
      batch_seq INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('processing', 'accepted')),
      http_status INTEGER,
      response_json TEXT,
      record_count INTEGER NOT NULL DEFAULT 0,
      durable_prefix_count INTEGER NOT NULL DEFAULT 0,
      manifest_fingerprint TEXT NOT NULL DEFAULT '',
      semantic_capability_identity TEXT NOT NULL DEFAULT '',
      record_positions_json TEXT,
      created_at TEXT NOT NULL,
      accepted_at TEXT,
      CHECK (durable_prefix_count >= 0 AND durable_prefix_count <= record_count),
      CHECK (status <> 'accepted' OR durable_prefix_count = record_count),
      PRIMARY KEY(device_id, batch_id, body_hash),
      UNIQUE(device_id, batch_id),
      FOREIGN KEY(device_id) REFERENCES device_exporters(device_id) ON DELETE CASCADE
    );
    INSERT INTO device_ingest_batch_outcomes(
      device_id, batch_id, body_hash, source_instance_id, status, http_status,
      response_json, record_count, durable_prefix_count, created_at, accepted_at
    )
    SELECT device_id, batch_id, body_hash, source_instance_id, 'accepted',
           http_status, response_json,
           MAX(0, COALESCE(json_extract(response_json, '$.accepted_record_count'), 0)),
           MAX(0, COALESCE(json_extract(response_json, '$.accepted_record_count'), 0)),
           created_at, created_at
      FROM device_ingest_batch_outcomes_legacy;
    DROP TABLE device_ingest_batch_outcomes_legacy;
    CREATE INDEX IF NOT EXISTS idx_device_ingest_batch_outcomes_source
      ON device_ingest_batch_outcomes(device_id, source_instance_id, created_at);
  `);
}

// Reset-safe record-source checkpoint: a non-null counter on
// connector_instances, initialized to zero, that a supported stream or
// connector-wide reset increments by the number of distinct stream
// namespaces whose pre-reset state held a version_counter row or a live
// canonical record. Combined with the per-stream version_counter vector it
// makes the composite checkpoint immune to the ABA collision a bare version
// vector has (reset deletes version_counter; reinsertion can recreate the
// same vector around different canonical records).
// Spec: openspec/changes/reconcile-active-summary-evidence/design.md
function ensureRecordResetGenerationColumn(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "connector_instances", "record_reset_generation", "INTEGER NOT NULL DEFAULT 0");
}

// The value of a manifest's own `capabilities.record_identity.generation` (an integer a connector author raises when
// records are named differently) that this connection is on, and when it was last raised for it. 0 and NULL mean no
// update has renamed its records. Records first copied before `records_renamed_at` keep their old names; nothing is
// cleared (records-renamed-notice.ts).
function ensureRecordIdentityGenerationColumns(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "connector_instances", "record_identity_generation", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_instances", "records_renamed_at", "TEXT");
}

// Per-connection collection revision (server/stores/collection-revision-store.ts):
// a monotonic counter the server assigns at commit to every observed event that
// can establish or retire a local coverage proof. `connector_instances` holds
// the high-water mark; `connector_state.collection_revision` is the revision of
// the commit that last wrote the row. Rows that predate the columns read NULL,
// and a NULL proof revision is unknown coverage.
function ensureCollectionRevisionColumns(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "connector_instances", "collection_revision", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_instances", "collection_revision_event", "TEXT");
  addColumnIfMissing(raw, "connector_instances", "collection_revision_run_id", "TEXT");
  addColumnIfMissing(raw, "connector_instances", "collection_revision_at", "TEXT");
  addColumnIfMissing(raw, "connector_state", "collection_revision", "INTEGER");
  // Run order (collection-revision-store.ts): the last issued run sequence, the
  // storage epoch a restore step increments, and the newest observation of the
  // highest observed run sequence. A positive proof is eligible only while it
  // is that observation, in the current storage epoch.
  addColumnIfMissing(raw, "connector_instances", "run_sequence_issued", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_instances", "storage_epoch", "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing(raw, "connector_instances", "run_order_sequence", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_instances", "run_order_event", "TEXT");
  addColumnIfMissing(raw, "connector_instances", "run_order_run_id", "TEXT");
  addColumnIfMissing(raw, "connector_instances", "run_order_revision", "INTEGER");
  raw.exec(`
    CREATE TABLE IF NOT EXISTS collection_run_sequences (
      connector_instance_id TEXT NOT NULL
        REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      run_sequence INTEGER NOT NULL,
      storage_epoch INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      source_instance_id TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      PRIMARY KEY (connector_instance_id, run_id)
    )
  `);
}

// A previous boot could create collection_run_sequences before rebuilding
// connector_instances. SQLite then retargeted its foreign key to the renamed
// table, which those rebuilds later dropped. Rebuild only when the stored FK
// does not name the final connector_instances table, preserving every row.
function repairCollectionRunSequencesForeignKey(raw: SqliteDatabase): void {
  const foreignKeys = raw
    .prepare("PRAGMA foreign_key_list(collection_run_sequences)")
    .all() as Array<{ table: string }>;
  if (foreignKeys.length === 1 && foreignKeys[0]?.table === "connector_instances") {
    return;
  }

  const foreignKeysEnabled = raw.pragma("foreign_keys", { simple: true }) === 1;
  if (foreignKeysEnabled) {
    raw.pragma("foreign_keys = OFF");
  }
  try {
    raw.transaction(() => {
      if (
        raw
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collection_run_sequences_new'")
          .get()
      ) {
        throw new Error("Found unfinished collection_run_sequences migration table; refusing to overwrite it.");
      }
      raw.exec(`
        CREATE TABLE collection_run_sequences_new (
          connector_instance_id TEXT NOT NULL
            REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE,
          run_id TEXT NOT NULL,
          run_sequence INTEGER NOT NULL,
          storage_epoch INTEGER NOT NULL,
          device_id TEXT NOT NULL,
          source_instance_id TEXT NOT NULL,
          issued_at TEXT NOT NULL,
          PRIMARY KEY (connector_instance_id, run_id)
        );
        INSERT INTO collection_run_sequences_new(
          connector_instance_id, run_id, run_sequence, storage_epoch,
          device_id, source_instance_id, issued_at
        )
        SELECT connector_instance_id, run_id, run_sequence, storage_epoch,
               device_id, source_instance_id, issued_at
          FROM collection_run_sequences;
        DROP TABLE collection_run_sequences;
        ALTER TABLE collection_run_sequences_new RENAME TO collection_run_sequences;
      `);
      const foreignKeyViolations = raw.prepare("PRAGMA foreign_key_check").all();
      if (foreignKeyViolations.length > 0) {
        throw new Error(
          `collection_run_sequences migration failed foreign_key_check: ${JSON.stringify(foreignKeyViolations)}`
        );
      }
    })();
  } finally {
    if (foreignKeysEnabled) {
      raw.pragma("foreign_keys = ON");
    }
  }
}

// The legacy rebuilds above can drop run_sequence_issued and storage_epoch, and
// ensureCollectionRevisionColumns re-adds them at their defaults while
// collection_run_sequences keeps the sequences already issued. The next run
// start would then reuse sequence space and an older retained run could
// outrank it. Raise (never lower) each counter to cover the retained rows.
// run_order_sequence is left alone: it is the highest OBSERVED sequence, a
// fresh observation sets it (RUN_ORDER_OBSERVATION), and a stale 0 only means
// no observation has been recorded yet. Idempotent and a single indexed pass,
// so it runs on every boot.
function reconcileRunOrderCounters(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  raw.transaction(() => {
    raw.exec(`
      UPDATE connector_instances
         SET storage_epoch = (
           SELECT MAX(rs.storage_epoch) FROM collection_run_sequences rs
            WHERE rs.connector_instance_id = connector_instances.connector_instance_id
         )
       WHERE storage_epoch < COALESCE((
           SELECT MAX(rs.storage_epoch) FROM collection_run_sequences rs
            WHERE rs.connector_instance_id = connector_instances.connector_instance_id
         ), 0);
      UPDATE connector_instances
         SET run_sequence_issued = (
           SELECT MAX(rs.run_sequence) FROM collection_run_sequences rs
            WHERE rs.connector_instance_id = connector_instances.connector_instance_id
              AND rs.storage_epoch = connector_instances.storage_epoch
         )
       WHERE run_sequence_issued < COALESCE((
           SELECT MAX(rs.run_sequence) FROM collection_run_sequences rs
            WHERE rs.connector_instance_id = connector_instances.connector_instance_id
              AND rs.storage_epoch = connector_instances.storage_epoch
         ), 0);
    `);
  })();
}

function ensureConnectorSummaryEvidenceColumns(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "connector_summary_evidence", "last_record_updated_at", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "stream_records_json", "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(
    raw,
    "connector_summary_evidence",
    "retained_bytes_json",
    'TEXT NOT NULL DEFAULT \'{"record_json_bytes":0,"record_changes_json_bytes":0,"blob_bytes":0,"total_bytes":0}\''
  );
  addColumnIfMissing(raw, "connector_summary_evidence", "total_retained_bytes", "INTEGER NOT NULL DEFAULT 0");
  // Durable per-stream latest-attempt evidence: raw runtime facts from the
  // newest terminal run that attempted each stream, plus the highest terminal
  // spine event_seq folded into the map. NULL seq = never folded (pre-change
  // row); the reconcile pass backfills it from terminal events. Raw facts
  // only — coverage is derived on read.
  addColumnIfMissing(raw, "connector_summary_evidence", "stream_latest_facts_json", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "stream_facts_event_seq", "INTEGER");
  // Fold-logic version this row's stream_latest_facts_json/stream_facts_event_seq
  // were computed under. NULL/behind-current means the row's fold checkpoint is
  // not trustworthy under the CURRENT fold semantics even though it is a real
  // event_seq — the fold treats it exactly like a NULL checkpoint (re-derive
  // from full history) so a fold-logic fix (e.g. the monotonic-coverage guard)
  // self-heals every existing row on its next reconcile pass, not merely future
  // terminal events. See STREAM_FACTS_FOLD_LOGIC_VERSION in
  // connector-summary-read-model.ts.
  addColumnIfMissing(raw, "connector_summary_evidence", "stream_facts_fold_version", "INTEGER");
  // Orthogonal typed evidence components (reconcile-active-summary-evidence):
  // the exact normalized reset-safe checkpoint this row's record_snapshot
  // was last computed against (for record_checkpoint_mismatch detection),
  // the manifest declaration fingerprint this row's stream declarations
  // were last computed against, and each component's independent
  // current/unobserved/stale/failed state + sanitized reason code. Spec:
  // openspec/changes/reconcile-active-summary-evidence/design.md
  addColumnIfMissing(raw, "connector_summary_evidence", "record_checkpoint_json", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "manifest_fingerprint", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "record_snapshot_state", "TEXT NOT NULL DEFAULT 'unobserved'");
  addColumnIfMissing(raw, "connector_summary_evidence", "record_snapshot_reason_code", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "terminal_facts_state", "TEXT NOT NULL DEFAULT 'unobserved'");
  addColumnIfMissing(raw, "connector_summary_evidence", "terminal_facts_reason_code", "TEXT");
  addColumnIfMissing(
    raw,
    "connector_summary_evidence",
    "manifest_declaration_state",
    "TEXT NOT NULL DEFAULT 'unavailable'"
  );
  addColumnIfMissing(raw, "connector_summary_evidence", "manifest_declaration_reason_code", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "retained_bytes_state", "TEXT NOT NULL DEFAULT 'unobserved'");
  addColumnIfMissing(raw, "connector_summary_evidence", "retained_bytes_reason_code", "TEXT");
  addColumnIfMissing(raw, "connector_summary_evidence", "manifest_generation", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_summary_evidence", "canonical_evidence_revision", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_summary_evidence", "source_revision", "INTEGER");
  addColumnIfMissing(raw, "connector_summary_evidence", "schedule_checkpoint", "TEXT NOT NULL DEFAULT 'unobserved'");
  addColumnIfMissing(raw, "connector_summary_evidence", "run_lifecycle_event_seq", "INTEGER");
  addColumnIfMissing(raw, "connector_summary_evidence", "list_summary_projection_reason_code", "TEXT");
  // Drop the unreachable list-summary projection cache (2026-08-28). The
  // payload was gated on `list_summary_projection_state = 'current'`, a value
  // no code path ever wrote — every write set 'stale' — so the cache could not
  // hit by construction while still costing ~8 kB per row on each repair.
  // Bounded, idempotent DDL only; it does not scan or rewrite rows. The
  // sibling `_reason_code` column stays: it is populated on every row and is
  // the projection state owners actually read.
  for (const column of [
    "list_summary_projection_json",
    "list_summary_projection_state",
    "list_summary_projection_computed_at",
  ]) {
    if (hasTableColumn(raw, "connector_summary_evidence", column)) {
      raw.exec(`ALTER TABLE connector_summary_evidence DROP COLUMN ${column}`);
    }
  }
}

function ensureRetainedSizeStoredFigureColumns(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "retained_size_connection", "blob_owned_bytes", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "retained_size_connection", "generation", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "retained_size_connection", "initialised", "INTEGER NOT NULL DEFAULT 0");
  // Do not infer a full measurement from inherited mutable figures or a timestamp.
  addColumnIfMissing(raw, "retained_size_connection", "measured_at", "TEXT");
  addColumnIfMissing(raw, "retained_size_connection", "measured_bytes", "INTEGER");
  addColumnIfMissing(raw, "retained_size_connection", "measured_generation", "INTEGER NOT NULL DEFAULT 0");
  for (const column of ["earliest_ingested_at", "latest_ingested_at", "earliest_record_time", "latest_record_time", "consent_time_field"]) {
    addColumnIfMissing(raw, "retained_size_stream", column, "TEXT");
  }
  addColumnIfMissing(raw, "retained_size_stream", "bounds_dirty", "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing(raw, "retained_size_stream", "generation", "INTEGER NOT NULL DEFAULT 0");
}

function ensureRetainedSizeRejectionColumns(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  const needsRepair = (raw.prepare("PRAGMA table_info(retained_size_connection)").all() as { name: string }[]).every(
    (column) => column.name !== "record_rejection_payload_bytes"
  );
  for (const table of [
    "retained_size_connection",
    "retained_size_stream",
    "retained_size_record_family",
    "retained_size_top_rows",
  ]) {
    addColumnIfMissing(raw, table, "record_rejection_payload_bytes", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(raw, table, "record_rejection_count", "INTEGER NOT NULL DEFAULT 0");
  }
  if (!needsRepair) {
    return;
  }
  raw.exec(`
    INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty)
    SELECT connector_instance_id, MAX(connector_id), stream, 1
      FROM record_rejections
     GROUP BY connector_instance_id, stream
    ON CONFLICT(connector_instance_id, stream) DO UPDATE SET dirty = 1;
    INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty)
    SELECT connector_instance_id, MAX(connector_id), 1
      FROM record_rejections
     GROUP BY connector_instance_id
    ON CONFLICT(connector_instance_id) DO UPDATE SET dirty = 1;
  `);
}

/**
 * Install the provider-neutral SQLite source-revision boundary after all
 * legacy table rebuilds have completed. `connector_instances.source_revision`
 * is the one per-instance monotonic receipt; the nullable evidence copy is
 * the receipt captured by a built row. Source triggers advance only the
 * canonical receipt. Evidence invalidation is best effort, so a projection
 * fault can never roll back a canonical write. The caller installs this
 * primitive inside one BEGIN IMMEDIATE migration transaction.
 */
function ensureConnectorSummarySourceRevisionPrimitive(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  // Test-only marker: the surrounding transaction is already BEGIN IMMEDIATE,
  // so a second connection that observes this file is guaranteed to contend
  // with the installation lock rather than enter an unprotected DDL gap.
  testOnlySourceRevisionInstallationLockMarker();
  const sourceTables = [
    "records",
    "version_counter",
    "connector_schedules",
    "controller_active_runs",
    "spine_events",
    "retained_size_connection",
    "retained_size_stream",
    "manifest_write_violations",
  ] as const;
  const legacySourceTables = [
    "record_changes",
    "blobs",
    "blob_bindings",
    "run_history",
    "retained_size_record_family",
    "retained_size_top_rows",
  ] as const;
  addColumnIfMissing(raw, "connector_instances", "source_revision", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_summary_evidence", "source_revision", "INTEGER");

  raw.exec(`
    UPDATE connector_instances SET source_revision = 0 WHERE source_revision IS NULL;
    UPDATE connector_instances
       SET source_revision = CAST(source_revision AS INTEGER)
     WHERE source_revision IS NOT NULL
       AND typeof(source_revision) <> 'integer';
    UPDATE connector_summary_evidence
       SET source_revision = CAST(source_revision AS INTEGER)
     WHERE source_revision IS NOT NULL
       AND typeof(source_revision) <> 'integer';
  `);

  // Source tables whose rows carry connector_instance_id. The spine fallback
  // matches the existing normalized column and legacy JSON identity. UPDATE
  // touches NEW and OLD identities with one set-based UPDATE, so a move cannot
  // leave either instance with a falsely clean receipt. Tables that are
  // maintained as derived implementation details are intentionally absent:
  // their writes do not add canonical facts that the summary repair reads.
  const sourceIdentity = (prefix: string, table: string): string => {
    if (table === "spine_events") {
      return `COALESCE(
        NULLIF(${prefix}.connector_instance_id, ''),
        NULLIF(json_extract(${prefix}.data_json, '$.connector_instance_id'), ''),
        NULLIF(json_extract(${prefix}.data_json, '$.connection_id'), '')
      )`;
    }
    return `NULLIF(${prefix}.connector_instance_id, '')`;
  };
  const advance = (identitySql: string): string => `
      UPDATE connector_instances
         SET source_revision = CASE
           WHEN source_revision IS NULL THEN 0
           WHEN source_revision < 9223372036854775807 THEN source_revision + 1
           ELSE 9223372036854775807
         END
       WHERE connector_instance_id = ${identitySql};`;
  const advanceEither = (newIdentitySql: string, oldIdentitySql: string): string => `
      UPDATE connector_instances
         SET source_revision = CASE
           WHEN source_revision IS NULL THEN 0
           WHEN source_revision < 9223372036854775807 THEN source_revision + 1
           ELSE 9223372036854775807
         END
       WHERE connector_instance_id IN (${newIdentitySql}, ${oldIdentitySql});`;
  // A chunk receipt proves only the id prefix it folded. Records appended
  // above its durable boundary leave that proof intact even though the broad
  // source_revision advances. A record mutation at or below the boundary
  // destroys the proof, so the records triggers delete exactly that receipt
  // in the same transaction as the canonical write and receipt advance.
  const deleteChunkForPrefix = (identitySql: string, recordIdSql: string): string => `
      DELETE FROM connector_summary_evidence_repair_chunk
       WHERE connector_instance_id = ${identitySql}
         AND ${recordIdSql} <= resume_after_id;`;
  const deleteChunkForEitherPrefix = (
    newIdentitySql: string,
    oldIdentitySql: string,
    newRecordIdSql: string,
    oldRecordIdSql: string
  ): string => `
      DELETE FROM connector_summary_evidence_repair_chunk
       WHERE (connector_instance_id = ${newIdentitySql} AND ${newRecordIdSql} <= resume_after_id)
          OR (connector_instance_id = ${oldIdentitySql} AND ${oldRecordIdSql} <= resume_after_id);`;

  for (const table of sourceTables) {
    const insertName = `pdpp_source_revision_${table}_insert`;
    const updateName = `pdpp_source_revision_${table}_update`;
    const deleteName = `pdpp_source_revision_${table}_delete`;
    // spine_events are append/delete lifecycle facts. Its terminal manifest
    // stamp performs an internal INSERT-time UPDATE, so omit UPDATE here to
    // avoid counting that implementation detail as a second source touch.
    const updateTrigger =
      table === "spine_events"
        ? ""
        : `
      CREATE TRIGGER ${updateName}
        AFTER UPDATE ON ${table}
        BEGIN
          ${advanceEither(sourceIdentity("NEW", table), sourceIdentity("OLD", table))}
          ${
            table === "records"
              ? deleteChunkForEitherPrefix(
                  sourceIdentity("NEW", table),
                  sourceIdentity("OLD", table),
                  "NEW.id",
                  "OLD.id"
                )
              : ""
          }
        END;`;
    raw.exec(`
      DROP TRIGGER IF EXISTS ${insertName};
      DROP TRIGGER IF EXISTS ${updateName};
      DROP TRIGGER IF EXISTS ${deleteName};
      CREATE TRIGGER ${insertName}
        AFTER INSERT ON ${table}
        BEGIN
          ${advance(sourceIdentity("NEW", table))}
          ${table === "records" ? deleteChunkForPrefix(sourceIdentity("NEW", table), "NEW.id") : ""}
        END;
      ${updateTrigger}
      CREATE TRIGGER ${deleteName}
        AFTER DELETE ON ${table}
        BEGIN
          ${advance(sourceIdentity("OLD", table))}
          ${table === "records" ? deleteChunkForPrefix(sourceIdentity("OLD", table), "OLD.id") : ""}
        END;
    `);
  }

  for (const table of legacySourceTables) {
    raw.exec(`
      DROP TRIGGER IF EXISTS pdpp_source_revision_${table}_insert;
      DROP TRIGGER IF EXISTS pdpp_source_revision_${table}_update;
      DROP TRIGGER IF EXISTS pdpp_source_revision_${table}_delete;
    `);
  }

  // Identity/manifest-generation edits are canonical source mutations even
  // when they do not touch one of the child source tables. Excluding
  // source_revision from UPDATE OF prevents the receipt's own internal update
  // from recursively advancing itself.
  raw.exec(`
    DROP TRIGGER IF EXISTS pdpp_source_revision_connector_instances_update;
    CREATE TRIGGER pdpp_source_revision_connector_instances_update
      AFTER UPDATE OF owner_subject_id, connector_id, display_name, status,
        source_kind, source_binding_key, source_binding_json, created_at,
        updated_at, revoked_at, manifest_generation, record_reset_generation,
        record_identity_generation
      ON connector_instances
      BEGIN
        ${advance("NEW.connector_instance_id")}
      END;

    DROP TRIGGER IF EXISTS pdpp_source_revision_connectors_manifest_update;
    CREATE TRIGGER pdpp_source_revision_connectors_manifest_update
      AFTER UPDATE OF connector_id, manifest ON connectors
      BEGIN
        UPDATE connector_instances
           SET source_revision = CASE
             WHEN source_revision IS NULL THEN 0
             WHEN source_revision < 9223372036854775807 THEN source_revision + 1
             ELSE 9223372036854775807
           END
         WHERE connector_id IN (NEW.connector_id, OLD.connector_id);
      END;
  `);
}

function ensureConnectorMaintenanceCursorColumns(raw: SqliteDatabase): void {
  addColumnIfMissing(raw, "connector_maintenance_cursor", "generation", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_maintenance_cursor", "lease_token", "TEXT");
  addColumnIfMissing(raw, "connector_maintenance_cursor", "lease_expires_at", "TEXT");
}

function migrateManifestWriteViolations(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  if (!hasTableColumn(raw, "manifest_write_violations", "manifest_fingerprint")) {
    return;
  }
  raw.transaction(() => {
    raw.exec("ALTER TABLE manifest_write_violations RENAME TO manifest_write_violations_legacy_generation");
    raw.exec(`CREATE TABLE manifest_write_violations (
      connector_instance_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      manifest_generation INTEGER NOT NULL,
      provenance TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY(connector_instance_id, stream, manifest_generation)
    )`);
    // Legacy fingerprint-only rows have no durable event identity. Preserve
    // them as explicitly historical so they can never accuse generation 0.
    raw.exec(`INSERT INTO manifest_write_violations(connector_instance_id, stream, manifest_generation, provenance, observed_at)
      SELECT connector_instance_id, stream,
             -ROW_NUMBER() OVER (PARTITION BY connector_instance_id, stream ORDER BY observed_at, manifest_fingerprint),
             provenance, observed_at
      FROM manifest_write_violations_legacy_generation`);
    raw.exec("DROP TABLE manifest_write_violations_legacy_generation");
  })();
}

function ensureBrowserSurfaceLeaseIndexes(raw: SqliteDatabase): void {
  raw.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_leases_one_non_terminal_run
  ON browser_surface_leases(run_id)
  WHERE status NOT IN ('released', 'expired', 'deferred', 'cancelled', 'surface_failed');

CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_leases_one_active_surface
  ON browser_surface_leases(surface_id)
  WHERE surface_id IS NOT NULL AND status = 'leased';

CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_surface_leases_one_pending_connector_profile
  ON browser_surface_leases(connector_id, profile_key, COALESCE(account_key, ''))
  WHERE status IN ('waiting_for_browser_surface', 'starting_surface');

CREATE INDEX IF NOT EXISTS idx_browser_surface_leases_non_terminal
  ON browser_surface_leases(status, priority_class, requested_at);
`);
}

const BROWSER_SURFACE_LEASE_GENERATED_OBJECTS = new Set([
  "idx_browser_surface_leases_one_non_terminal_run",
  "idx_browser_surface_leases_one_active_surface",
  "idx_browser_surface_leases_one_pending_connector_profile",
  "idx_browser_surface_leases_non_terminal",
]);

const BROWSER_SURFACE_LEASE_ENUMS = {
  priority_class: {
    current: ["interactive", "background"],
    legacy: ["owner_interactive", "scheduled_refresh"],
    mixed: ["owner_interactive", "scheduled_refresh", "interactive", "background"],
  },
  status: {
    current: [
      "waiting_for_browser_surface",
      "starting_surface",
      "leased",
      "released",
      "expired",
      "deferred",
      "cancelled",
      "surface_failed",
    ],
    legacy: ["waiting_for_browser_surface", "leased", "released", "expired", "deferred", "cancelled", "surface_failed"],
  },
  wait_reason: {
    current: [
      "capacity_full",
      "surface_starting",
      "surface_unhealthy",
      "surface_start_failed",
      "surface_readiness_timeout",
      "incompatible_static_profile",
      "launch_precondition_failed",
      "lease_wait_timeout",
      "retained_capacity_reserved",
    ],
    intermediate: [
      "capacity_full",
      "surface_starting",
      "surface_unhealthy",
      "surface_start_failed",
      "surface_readiness_timeout",
      "incompatible_static_profile",
      "launch_precondition_failed",
      "lease_wait_timeout",
    ],
    legacy: [
      "capacity_full",
      "surface_starting",
      "surface_unhealthy",
      "incompatible_static_profile",
      "launch_precondition_failed",
      "lease_wait_timeout",
    ],
  },
};

function sameEnumMembers(actual: string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((value) => expected.includes(value));
}

function enumLiterals(sql: string): string[] {
  return [...sql.matchAll(/'((?:''|[^'])*)'/g)].map((match) => match[1]?.replaceAll("''", "'") ?? "");
}

function sqliteLeaseCheckPattern(column: string): RegExp {
  const quotedColumn = `(?:${column}|"${column}")`;
  if (column === "wait_reason") {
    return new RegExp(
      `((?:CONSTRAINT\\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\\s+)?)CHECK\\s*\\(\\s*${quotedColumn}\\s+IS\\s+NULL\\s+OR\\s+${quotedColumn}\\s+IN\\s*\\([^)]*\\)\\s*\\)`,
      "gi"
    );
  }
  return new RegExp(
    `((?:CONSTRAINT\\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\\s+)?)CHECK\\s*\\(\\s*${quotedColumn}\\s+IN\\s*\\([^)]*\\)\\s*\\)`,
    "gi"
  );
}

function sqliteLeaseCheckSql(column: string, values: readonly string[]): string {
  const allowed = values.map((value) => `'${value}'`).join(", ");
  return column === "wait_reason"
    ? `CHECK (${column} IS NULL OR ${column} IN (${allowed}))`
    : `CHECK (${column} IN (${allowed}))`;
}

function transformSupportedLeaseChecks(createSql: string): { changed: boolean; createSql: string } {
  let changed = false;
  let transformed = createSql;
  for (const [column, shapes] of Object.entries(BROWSER_SURFACE_LEASE_ENUMS)) {
    let found = 0;
    transformed = transformed.replace(sqliteLeaseCheckPattern(column), (whole: string, prefix: string) => {
      found += 1;
      const values = enumLiterals(whole);
      const knownShape = Object.values(shapes).find((shape) => sameEnumMembers(values, shape));
      if (!knownShape) {
        throw new Error(`Unsupported browser_surface_leases ${column} CHECK shape; refusing a lossy migration.`);
      }
      if (!sameEnumMembers(values, shapes.current)) {
        changed = true;
      }
      return `${prefix}${sqliteLeaseCheckSql(column, shapes.current)}`;
    });
    if (found !== 1) {
      throw new Error(
        `Expected exactly one direct browser_surface_leases ${column} CHECK; refusing a lossy migration.`
      );
    }
  }
  return { changed, createSql: transformed };
}

function quoteSqliteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function sqliteLeaseDependentObjects(raw: SqliteDatabase): Array<{ name: string; sql: string }> {
  interface DependentObject {
    name: string;
    sql: string;
  }
  const objects = raw
    .prepare(`
    SELECT type, name, sql
    FROM sqlite_master
    WHERE tbl_name = 'browser_surface_leases'
      AND type IN ('index', 'trigger')
      AND sql IS NOT NULL
    ORDER BY type, name
  `)
    .all() as DependentObject[];
  return objects.filter((object) => !BROWSER_SURFACE_LEASE_GENERATED_OBJECTS.has(object.name));
}

function migrateBrowserSurfaceLeaseEnumChecks(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  // SQLite cannot rebuild a referenced table while foreign-key enforcement is
  // enabled: dropping the old table invalidates inbound references before the
  // replacement takes its name. Disable enforcement only around this single
  // connection's transaction, then run foreign_key_check before committing.
  const foreignKeysEnabled = raw.pragma("foreign_keys", { simple: true }) === 1;
  if (foreignKeysEnabled) {
    raw.pragma("foreign_keys = OFF");
  }
  try {
    raw.transaction(() => {
      if (
        raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'browser_surface_leases_new'").get()
      ) {
        throw new Error("Found unfinished browser_surface_leases_new migration table; refusing to overwrite it.");
      }
      if (!hasTableColumn(raw, "browser_surface_leases", "surface_subject_id")) {
        raw.exec("ALTER TABLE browser_surface_leases ADD COLUMN surface_subject_id TEXT");
      }
      const row = raw
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'browser_surface_leases'")
        .get();
      const originalSql = typeof row?.sql === "string" ? row.sql : "";
      const { createSql, changed } = transformSupportedLeaseChecks(originalSql);
      const oldRows = raw
        .prepare(
          "SELECT 1 FROM browser_surface_leases WHERE priority_class IN ('owner_interactive', 'scheduled_refresh') LIMIT 1"
        )
        .get();
      if (!(changed || oldRows)) {
        return;
      }
      const newTableSql = createSql.replace(
        BROWSER_SURFACE_LEASE_CREATE_TABLE_NAME_PATTERN,
        "$1browser_surface_leases_new"
      );
      if (newTableSql === createSql) {
        throw new Error("Unsupported browser_surface_leases CREATE TABLE shape; refusing a lossy migration.");
      }
      const dependentObjects = sqliteLeaseDependentObjects(raw);
      const columns = tableColumns(raw, "browser_surface_leases");
      if (!columns.includes("priority_class")) {
        throw new Error("browser_surface_leases has no priority_class column.");
      }
      const quotedColumns = columns.map(quoteSqliteIdentifier).join(", ");
      const projection = columns
        .map((column) =>
          column === "priority_class"
            ? "CASE priority_class WHEN 'owner_interactive' THEN 'interactive' WHEN 'scheduled_refresh' THEN 'background' ELSE priority_class END"
            : quoteSqliteIdentifier(column)
        )
        .join(", ");
      raw.exec("PRAGMA defer_foreign_keys = ON");
      raw.exec(newTableSql);
      raw.exec(
        `INSERT INTO browser_surface_leases_new (${quotedColumns}) SELECT ${projection} FROM browser_surface_leases`
      );
      raw.exec("DROP TABLE browser_surface_leases");
      raw.exec("ALTER TABLE browser_surface_leases_new RENAME TO browser_surface_leases");
      ensureBrowserSurfaceLeaseIndexes(raw);
      for (const object of dependentObjects) {
        raw.exec(object.sql);
      }
      const foreignKeyViolations = raw.prepare("PRAGMA foreign_key_check").all();
      if (foreignKeyViolations.length > 0) {
        throw new Error(
          `browser_surface_leases migration failed foreign_key_check: ${JSON.stringify(foreignKeyViolations)}`
        );
      }
    })();
  } finally {
    if (foreignKeysEnabled) {
      raw.pragma("foreign_keys = ON");
    }
  }
}

function tableColumns(raw: SqliteDatabase, table: string): string[] {
  return raw
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((c) => c.name as string);
}

function hasTableColumn(raw: SqliteDatabase, table: string, column: string): boolean {
  return tableColumns(raw, table).includes(column);
}

function migrateClientEventSubscriptionAuthority(raw: SqliteDatabase): void {
  const cols = raw.prepare("PRAGMA table_info(client_event_subscriptions)").all();
  const grantCol = cols.find((c) => c.name === "grant_id");
  const hasAuthorityKind = cols.some((c) => c.name === "authority_kind");
  if (hasAuthorityKind && grantCol && Number(grantCol.notnull) === 0) {
    return;
  }

  const authorityExpr = hasAuthorityKind ? "authority_kind" : "'client_grant'";
  raw.transaction(() => {
    raw.exec(`
DROP INDEX IF EXISTS idx_client_event_subscriptions_client;
DROP INDEX IF EXISTS idx_client_event_subscriptions_grant;
DROP INDEX IF EXISTS idx_client_event_subscriptions_authority;

ALTER TABLE client_event_subscriptions RENAME TO client_event_subscriptions_old_authority;

CREATE TABLE client_event_subscriptions (
  subscription_id        TEXT PRIMARY KEY,
  authority_kind         TEXT NOT NULL DEFAULT 'client_grant',
  grant_id               TEXT,
  client_id              TEXT NOT NULL,
  subject_id             TEXT NOT NULL,
  callback_url           TEXT NOT NULL,
  secret_hash            TEXT NOT NULL,
  secret_text            TEXT NOT NULL,
  scope_json             TEXT NOT NULL,
  status                 TEXT NOT NULL,
  verification_challenge TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  disabled_at            TEXT,
  disabled_reason        TEXT,
  CHECK (status IN (
    'pending_verification',
    'active',
    'disabled',
    'disabled_failure',
    'disabled_revoked',
    'deleted'
  )),
  CHECK (authority_kind IN ('client_grant', 'trusted_owner_agent')),
  CHECK (
    (authority_kind = 'client_grant' AND grant_id IS NOT NULL)
    OR (authority_kind = 'trusted_owner_agent' AND grant_id IS NULL)
  )
);

INSERT INTO client_event_subscriptions(
  subscription_id, authority_kind, grant_id, client_id, subject_id,
  callback_url, secret_hash, secret_text, scope_json, status,
  verification_challenge, created_at, updated_at, disabled_at, disabled_reason
)
SELECT
  subscription_id,
  ${authorityExpr},
  grant_id,
  client_id,
  subject_id,
  callback_url,
  secret_hash,
  secret_text,
  scope_json,
  status,
  verification_challenge,
  created_at,
  updated_at,
  disabled_at,
  disabled_reason
FROM client_event_subscriptions_old_authority;

DROP TABLE client_event_subscriptions_old_authority;

CREATE INDEX IF NOT EXISTS idx_client_event_subscriptions_client
  ON client_event_subscriptions(client_id, status);
CREATE INDEX IF NOT EXISTS idx_client_event_subscriptions_grant
  ON client_event_subscriptions(grant_id);
CREATE INDEX IF NOT EXISTS idx_client_event_subscriptions_authority
  ON client_event_subscriptions(authority_kind, subject_id, client_id, status);
`);
  })();
}

// Earlier versions queued an app's notice with the stored id of the account. The app must not get that id, so it goes out
// of the notices that still wait; a notice may name no account. The owner's own agent keeps it. Safe to repeat: this
// version names the account by the app's own handle, which stays.
function removeStoredIdsFromQueuedAppNotices(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  raw.exec(`
    UPDATE client_event_queue
       SET payload_json = json_remove(payload_json, '$.data.connection_id')
     WHERE status = 'pending'
       AND subscription_id IN (SELECT subscription_id FROM client_event_subscriptions WHERE authority_kind = 'client_grant')
       AND CASE WHEN json_valid(payload_json)
                THEN substr(json_extract(payload_json, '$.data.connection_id'), 1, 8) <> 'inst_v1_' END`);
}

function ensureClientEventSubscriptionAuthorityIndex(raw: SqliteDatabase): void {
  raw.exec(`
CREATE INDEX IF NOT EXISTS idx_client_event_subscriptions_authority
  ON client_event_subscriptions(authority_kind, subject_id, client_id, status);
`);
}

function stableJson(value: unknown): string {
  if (value === null) {
    return "{}";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function localDeviceConnectorId(connectorId: string): string {
  return `local-device:${encodeURIComponent(connectorId)}`;
}

function legacyLocalDeviceConnectorId(connectorId: string, sourceInstanceId: string): string {
  return `${localDeviceConnectorId(connectorId)}:${encodeURIComponent(sourceInstanceId)}`;
}

function defaultConnectorInstanceIdForBackfill(scope: SystemScope, raw: SqliteDatabase, connectorId: string): string {
  requireSystemScope(scope);
  const rows = raw
    .prepare(
      `SELECT connector_instance_id
       FROM connector_instances
      WHERE connector_id = ?
      ORDER BY connector_instance_id`
    )
    .all<ConnectorInstanceIdRow>(connectorId);
  const peopleTable = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'people'").get();
  const multiplePeople = peopleTable && raw.prepare("SELECT 1 FROM people LIMIT 1 OFFSET 1").get();
  if (rows.length === 1 && !multiplePeople) {
    return rows[0]?.connector_instance_id as string;
  }
  if (multiplePeople) {
    return `cin_unattributed_${createHash("sha256").update(connectorId).digest("hex").slice(0, 24)}`;
  }
  return canonicalConnectorInstanceId(LEGACY_SYNC_STATE_OWNER_SUBJECT_ID, connectorId, "account", "default");
}

function migrateConnectorSyncStateInstanceColumns(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  const ownerHasInstanceColumn = hasTableColumn(raw, "connector_state", "connector_instance_id");
  const grantHasInstanceColumn = hasTableColumn(raw, "grant_connector_state", "connector_instance_id");
  if (ownerHasInstanceColumn && grantHasInstanceColumn) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const migration = raw.transaction(() => {
    const ownerRows = raw
      .prepare(
        `SELECT connector_id,
              ${ownerHasInstanceColumn ? "connector_instance_id," : ""}
              stream,
              state_json,
              updated_at
         FROM connector_state
        ORDER BY connector_id, stream`
      )
      .all<ConnectorStateRow>();
    const grantRows = raw
      .prepare(
        `SELECT grant_id,
              connector_id,
              ${grantHasInstanceColumn ? "connector_instance_id," : ""}
              stream,
              state_json,
              updated_at
         FROM grant_connector_state
        ORDER BY grant_id, connector_id, stream`
      )
      .all<GrantConnectorStateRow>();
    const byConnector = new Map<string, string>();
    const resolveInstanceId = (row: ConnectorStateRow | GrantConnectorStateRow): string => {
      if (typeof row.connector_instance_id === "string" && row.connector_instance_id.trim()) {
        return row.connector_instance_id.trim();
      }
      const connectorId = row.connector_id;
      if (!byConnector.has(connectorId)) {
        byConnector.set(connectorId, defaultConnectorInstanceIdForBackfill(scope, raw, connectorId));
      }
      return getMappedValue(byConnector, connectorId);
    };

    raw.exec(`
      DROP TABLE connector_state;
      CREATE TABLE connector_state (
        connector_id  TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream        TEXT NOT NULL,
        state_json    TEXT NOT NULL,
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY(connector_instance_id, stream)
      );

      DROP TABLE grant_connector_state;
      CREATE TABLE grant_connector_state (
        grant_id      TEXT NOT NULL,
        connector_id  TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream        TEXT NOT NULL,
        state_json    TEXT NOT NULL,
        updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY(grant_id, connector_instance_id, stream)
      );
    `);

    const insertOwner = raw.prepare(
      `INSERT INTO connector_state(connector_id, connector_instance_id, stream, state_json, updated_at)
       VALUES(?, ?, ?, ?, ?)`
    );
    const insertGrant = raw.prepare(
      `INSERT INTO grant_connector_state(grant_id, connector_id, connector_instance_id, stream, state_json, updated_at)
       VALUES(?, ?, ?, ?, ?, ?)`
    );
    for (const row of ownerRows) {
      insertOwner.run(row.connector_id, resolveInstanceId(row), row.stream, row.state_json, row.updated_at);
    }
    for (const row of grantRows) {
      insertGrant.run(
        row.grant_id,
        row.connector_id,
        resolveInstanceId(row),
        row.stream,
        row.state_json,
        row.updated_at
      );
    }

    return {
      backfilledRows: (ownerHasInstanceColumn ? 0 : ownerRows.length) + (grantHasInstanceColumn ? 0 : grantRows.length),
      rebuilt: true,
    };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_sync_state_instance_columns", ...result });
  }
  return result;
}

function updateConnectorIdForInstance(
  raw: SqliteDatabase,
  table: string,
  oldConnectorId: string,
  newConnectorId: string,
  connectorInstanceId: string
): number {
  if (!(hasTableColumn(raw, table, "connector_id") && hasTableColumn(raw, table, "connector_instance_id"))) {
    return 0;
  }
  return raw
    .prepare(
      `UPDATE ${table}
        SET connector_id = ?
      WHERE connector_id = ?
        AND connector_instance_id = ?`
    )
    .run(newConnectorId, oldConnectorId, connectorInstanceId).changes;
}

interface LocalDeviceMigrationContext {
  getExistingInstanceByBinding: SqliteStatement;
  getTombstoneByBinding: SqliteStatement;
  legacyInstanceRows: SqliteStatement;
  now: string;
  opts: MigrationOptions;
  raw: SqliteDatabase;
  tables: readonly string[];
  updateSourceInstance: SqliteStatement;
  upsertConnector: SqliteStatement;
  upsertInstance: SqliteStatement;
}

interface LocalDeviceMigrationBinding {
  bindingKey: string;
  connectorKey: string;
  representative: LocalDeviceSourceRow;
  updatedAt: string;
}

function groupLocalDeviceMigrationRows(rows: LocalDeviceSourceRow[]) {
  const groups = new Map<string, LocalDeviceMigrationBinding>();
  return rows.map((row) => {
    const bindingKey = canonicalSourceBindingKey({ kind: "local_device", local_binding_name: row.local_binding_id });
    const connectorKey = canonicalConnectorKey(row.connector_id) ?? row.connector_id;
    const key = JSON.stringify([row.owner_subject_id, connectorKey, bindingKey]);
    const updatedAt = row.updated_at || row.created_at || "";
    const existing = groups.get(key);
    if (existing) {
      // Keep the same last row the ordered sweep used to leave behind, but
      // only project that row's binding onto the shared connection.
      existing.representative = row;
      if (updatedAt > existing.updatedAt) {
        existing.updatedAt = updatedAt;
      }
      return { binding: existing, row };
    }
    const binding = { bindingKey, connectorKey, representative: row, updatedAt };
    groups.set(key, binding);
    return { binding, row };
  });
}

interface LocalDeviceMigrationIdentity {
  currentInstanceId: string | null;
  existingBindingInstanceId: string | null;
  legacyInstanceId: string | null;
  oldConnectorId: string;
}

function resolveLocalDeviceMigrationIdentity(
  context: LocalDeviceMigrationContext,
  row: LocalDeviceSourceRow,
  { bindingKey, connectorKey }: LocalDeviceMigrationBinding
): LocalDeviceMigrationIdentity | null {
  const oldConnectorId = legacyLocalDeviceConnectorId(row.connector_id, row.source_instance_id);
  const legacyRows = context.legacyInstanceRows.all<ConnectorInstanceIdRow>(
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId,
    oldConnectorId
  );
  const legacyInstanceIds = [
    ...new Set(legacyRows.map((legacyRow) => legacyRow.connector_instance_id.trim()).filter(Boolean)),
  ];
  if (!row.connector_instance_id && legacyInstanceIds.length > 1) {
    throw new Error(
      `Cannot migrate local-device source_instance_id '${row.source_instance_id}': legacy rows under '${oldConnectorId}' have multiple connector_instance_ids (${legacyInstanceIds.join(", ")}) and device_source_instances.connector_instance_id is empty.`
    );
  }

  const currentInstanceId = row.connector_instance_id?.trim() || null;
  const legacyInstanceId: string | null = legacyInstanceIds[0] ?? null;
  const existingBinding = context.getExistingInstanceByBinding.get<ConnectorInstanceIdRow>(
    row.owner_subject_id,
    connectorKey,
    bindingKey
  );
  const existingBindingInstanceId: string | null = existingBinding?.connector_instance_id ?? null;
  if (currentInstanceId && existingBindingInstanceId && existingBindingInstanceId !== currentInstanceId) {
    throw new Error(
      `Cannot migrate local-device source_instance_id '${row.source_instance_id}': existing binding uses connector_instance_id '${existingBindingInstanceId}' but source row uses '${currentInstanceId}'.`
    );
  }
  if (legacyInstanceId && existingBindingInstanceId && existingBindingInstanceId !== legacyInstanceId) {
    throw new Error(
      `Cannot migrate local-device source_instance_id '${row.source_instance_id}': existing binding uses connector_instance_id '${existingBindingInstanceId}' but legacy rows use '${legacyInstanceId}'.`
    );
  }

  if (!(currentInstanceId || existingBindingInstanceId || legacyInstanceId)) {
    const tombstone = context.getTombstoneByBinding.get(row.owner_subject_id, connectorKey, bindingKey);
    if (tombstone) {
      if (typeof context.opts.onSchemaMigration === "function") {
        context.opts.onSchemaMigration({
          name: "local_device_connector_instances",
          skippedTombstonedRow: {
            connectorId: connectorKey,
            deviceId: row.device_id,
            sourceInstanceId: row.source_instance_id,
          },
        });
      }
      return null;
    }
  }

  return { currentInstanceId, existingBindingInstanceId, legacyInstanceId, oldConnectorId };
}

function migrateLocalDeviceConnectorRow(
  context: LocalDeviceMigrationContext,
  row: LocalDeviceSourceRow,
  binding: LocalDeviceMigrationBinding
): number {
  const { bindingKey, connectorKey, representative } = binding;
  const sourceBinding = {
    device_id: representative.device_id,
    kind: "local_device",
    local_binding_name: representative.local_binding_id,
    source_instance_id: representative.source_instance_id,
  };
  const identity = resolveLocalDeviceMigrationIdentity(context, row, binding);
  if (!identity) {
    return 0;
  }

  const resolvedInstanceId: string =
    identity.currentInstanceId ||
    identity.existingBindingInstanceId ||
    identity.legacyInstanceId ||
    canonicalConnectorInstanceId(row.owner_subject_id, connectorKey, "local_device", bindingKey);
  const createdAt = row.created_at || context.now;
  const updatedAt = row.updated_at || row.created_at || binding.updatedAt || context.now;
  const displayName = row.display_name || row.local_binding_id || row.connector_id;
  const needsSourceBackfill = identity.currentInstanceId !== resolvedInstanceId || row.connector_id !== connectorKey;
  // A bound, undated legacy row does not create a newer timestamp simply by booting.
  const projectedUpdatedAt =
    binding.updatedAt || (needsSourceBackfill || !identity.existingBindingInstanceId ? updatedAt : "");
  const status = row.status === "revoked" ? "revoked" : "active";
  const manifest = stableJson({
    connector_id: connectorKey,
    display_name: displayName,
    streams: [],
  });

  context.upsertConnector.run(connectorKey, manifest, createdAt);
  context.upsertInstance.run(
    resolvedInstanceId,
    row.owner_subject_id,
    connectorKey,
    representative.display_name || representative.local_binding_id || representative.connector_id,
    status,
    bindingKey,
    stableJson(sourceBinding),
    createdAt,
    projectedUpdatedAt,
    status === "revoked" ? (row.revoked_at ?? updatedAt) : null
  );
  let backfilledRows = 0;
  if (needsSourceBackfill) {
    context.updateSourceInstance.run(
      resolvedInstanceId,
      connectorKey,
      updatedAt,
      row.device_id,
      row.source_instance_id
    );
    backfilledRows += 1;
  }
  for (const table of context.tables) {
    backfilledRows += updateConnectorIdForInstance(
      context.raw,
      table,
      identity.oldConnectorId,
      connectorKey,
      resolvedInstanceId
    );
  }
  return backfilledRows;
}

function migrateLocalDeviceConnectorInstances(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  if (
    !(
      hasTableColumn(raw, "device_source_instances", "connector_instance_id") &&
      hasTableColumn(raw, "connector_instances", "source_binding_key") &&
      hasTableColumn(raw, "connector_instances", "source_binding_json")
    )
  ) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const rows = raw
    .prepare(
      `SELECT dsi.source_instance_id,
            dsi.device_id,
            dsi.connector_id,
            dsi.connector_instance_id,
            dsi.local_binding_id,
            dsi.display_name,
            dsi.status,
            dsi.created_at,
            dsi.updated_at,
            dsi.revoked_at,
            de.owner_subject_id
       FROM device_source_instances dsi
       JOIN device_exporters de ON de.device_id = dsi.device_id
      WHERE dsi.connector_id IS NOT NULL
        AND trim(dsi.connector_id) <> ''
        AND dsi.source_instance_id IS NOT NULL
        AND trim(dsi.source_instance_id) <> ''
      ORDER BY dsi.device_id, dsi.source_instance_id`
    )
    .all<LocalDeviceSourceRow>();
  if (rows.length === 0) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const tables: string[] = [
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
    "connector_schedules",
    "controller_active_runs",
    "scheduler_run_history",
    "scheduler_last_run_times",
  ];

  const migration = raw.transaction(() => {
    const legacyInstanceRows = raw.prepare(
      `SELECT connector_instance_id
         FROM (
           SELECT connector_instance_id FROM connector_state WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM grant_connector_state WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM records WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM record_changes WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM version_counter WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM blobs WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM blob_bindings WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM lexical_search_index WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM lexical_search_meta WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM semantic_search_rowid WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM semantic_search_blob WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM semantic_search_meta WHERE connector_id = ?
           UNION
           SELECT connector_instance_id FROM semantic_search_backfill_progress WHERE connector_id = ?
         )
        WHERE connector_instance_id IS NOT NULL
          AND trim(connector_instance_id) <> ''
        ORDER BY connector_instance_id`
    );
    const upsertConnector = raw.prepare(
      `INSERT INTO connectors(connector_id, manifest, created_at)
       VALUES(?, ?, ?)
       ON CONFLICT(connector_id) DO NOTHING`
    );
    const getExistingInstanceByBinding = raw.prepare(
      `SELECT connector_instance_id
         FROM connector_instances
        WHERE owner_subject_id = ?
          AND connector_id = ?
          AND source_kind = 'local_device'
          AND source_binding_key = ?
        LIMIT 1`
    );
    // Durability guard: this sweep runs on EVERY boot (not a one-time
    // upgrade — the top-of-function gate only checks that today's columns
    // exist), re-upserting a connector_instances row for every
    // device_source_instances row it finds. Owner delete clears
    // device_source_instances.connector_instance_id but leaves connector_id/
    // local_binding_id populated, so without this check a plain process
    // restart alone -- no re-enrollment, no HTTP call -- would silently
    // resurrect a deleted connection the next time this sweep runs. See
    // openspec/changes/fix-owner-delete-resurrection.
    const getTombstoneByBinding = raw.prepare(
      `SELECT connector_instance_id
         FROM connector_instance_tombstones
        WHERE owner_subject_id = ?
          AND connector_id = ?
          AND source_kind = 'local_device'
          AND source_binding_key = ?
        LIMIT 1`
    );
    // Existing connector lifecycle is owner authority. The device row is
    // migration input only and may remain active after a zero-cascade revoke.
    const upsertInstance = raw.prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       )
       VALUES(?, ?, ?, ?, ?, 'local_device', ?, ?, ?, ?, ?)
       ON CONFLICT(connector_instance_id) DO UPDATE SET
         owner_subject_id = excluded.owner_subject_id,
         connector_id = excluded.connector_id,
         display_name = excluded.display_name,
         source_kind = excluded.source_kind,
         source_binding_key = excluded.source_binding_key,
         source_binding_json = excluded.source_binding_json,
         updated_at = CASE
           WHEN excluded.updated_at > connector_instances.updated_at THEN excluded.updated_at
           ELSE connector_instances.updated_at
         END
       WHERE connector_instances.owner_subject_id IS NOT excluded.owner_subject_id
          OR connector_instances.connector_id IS NOT excluded.connector_id
          OR connector_instances.display_name IS NOT excluded.display_name
          OR connector_instances.source_kind IS NOT excluded.source_kind
          OR connector_instances.source_binding_key IS NOT excluded.source_binding_key
          OR connector_instances.source_binding_json IS NOT excluded.source_binding_json
          OR excluded.updated_at > connector_instances.updated_at`
    );
    const updateSourceInstance = raw.prepare(
      `UPDATE device_source_instances
          SET connector_instance_id = ?,
              connector_id = ?,
              updated_at = ?
        WHERE device_id = ?
          AND source_instance_id = ?`
    );

    const context: LocalDeviceMigrationContext = {
      getExistingInstanceByBinding,
      getTombstoneByBinding,
      legacyInstanceRows,
      now: new Date().toISOString(),
      opts,
      raw,
      tables,
      updateSourceInstance,
      upsertConnector,
      upsertInstance,
    };
    let backfilledRows = 0;
    for (const { binding, row } of groupLocalDeviceMigrationRows(rows)) {
      backfilledRows += migrateLocalDeviceConnectorRow(context, row, binding);
    }
    return { backfilledRows, rebuilt: false };
  });

  const result = migration();
  if (result.backfilledRows > 0 && typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "local_device_connector_instances", ...result });
  }
  return result;
}

// Add the `records.semantic_time` column on an EXISTING db (CREATE TABLE IF NOT
// EXISTS does not alter an existing table). DEFAULT '' makes this O(1) — no mass
// UPDATE on a large records table at boot. Existing rows keep ''; the substrate
// read COALESCEs '' -> emitted_at, so the merged-timeline sort is no worse than
// the prior emitted_at order until the chunked per-record semantic backfill
// (Step B) populates the real values. New writes set semantic_time at ingest.
function migrateRecordSemanticTimeColumn(raw: SqliteDatabase): { added: boolean } {
  if (hasTableColumn(raw, "records", "semantic_time")) {
    return { added: false };
  }
  raw.exec(`ALTER TABLE records ADD COLUMN semantic_time TEXT NOT NULL DEFAULT ''`);
  return { added: true };
}

function copyRecordStorageRows(
  scope: SystemScope,
  raw: SqliteDatabase,
  records: RecordStorageRow[],
  changes: RecordStorageRow[],
  counters: VersionCounterRow[],
  bindings: BlobBindingRow[]
): void {
  requireSystemScope(scope);
  const instanceIds = new Map<string, string>();
  const resolveInstanceId = (row: ConnectorScopedRow): string => {
    if (typeof row.connector_instance_id === "string" && row.connector_instance_id.trim()) {
      return row.connector_instance_id.trim();
    }
    if (!instanceIds.has(row.connector_id)) {
      instanceIds.set(row.connector_id, defaultConnectorInstanceIdForBackfill(scope, raw, row.connector_id));
    }
    return getMappedValue(instanceIds, row.connector_id);
  };

  const insertRecord = raw.prepare(
    `INSERT INTO records(id, connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, version, deleted, deleted_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const row of records) {
    insertRecord.run(
      row.id,
      row.connector_id,
      resolveInstanceId(row),
      row.stream,
      row.record_key,
      row.record_json,
      row.emitted_at,
      row.version,
      row.deleted,
      row.deleted_at
    );
  }

  const insertChange = raw.prepare(
    `INSERT INTO record_changes(connector_id, connector_instance_id, stream, record_key, version, record_json, emitted_at, deleted, deleted_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const row of changes) {
    insertChange.run(
      row.connector_id,
      resolveInstanceId(row),
      row.stream,
      row.record_key,
      row.version,
      row.record_json,
      row.emitted_at,
      row.deleted,
      row.deleted_at
    );
  }

  const insertCounter = raw.prepare(
    `INSERT INTO version_counter(connector_id, connector_instance_id, stream, max_version)
     VALUES(?, ?, ?, ?)`
  );
  for (const row of counters) {
    insertCounter.run(row.connector_id, resolveInstanceId(row), row.stream, row.max_version);
  }

  const insertBinding = raw.prepare(
    `INSERT INTO blob_bindings(blob_id, connector_id, connector_instance_id, stream, record_key, json_path)
     VALUES(?, ?, ?, ?, ?, ?)`
  );
  for (const row of bindings) {
    insertBinding.run(row.blob_id, row.connector_id, resolveInstanceId(row), row.stream, row.record_key, row.json_path);
  }
}

function migrateRecordStorageInstanceColumns(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  const recordsHaveInstance = hasTableColumn(raw, "records", "connector_instance_id");
  const changesHaveInstance = hasTableColumn(raw, "record_changes", "connector_instance_id");
  const countersHaveInstance = hasTableColumn(raw, "version_counter", "connector_instance_id");
  const bindingsHaveInstance = hasTableColumn(raw, "blob_bindings", "connector_instance_id");
  if (recordsHaveInstance && changesHaveInstance && countersHaveInstance && bindingsHaveInstance) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const migration = raw.transaction(() => {
    const records = raw
      .prepare(
        `SELECT id, connector_id, ${recordsHaveInstance ? "connector_instance_id," : ""} stream, record_key, record_json, emitted_at, version, deleted, deleted_at
         FROM records
        ORDER BY id`
      )
      .all<RecordStorageRow>();
    const changes = raw
      .prepare(
        `SELECT connector_id, ${changesHaveInstance ? "connector_instance_id," : ""} stream, record_key, version, record_json, emitted_at, deleted, deleted_at
         FROM record_changes
        ORDER BY connector_id, stream, version`
      )
      .all<RecordStorageRow>();
    const counters = raw
      .prepare(
        `SELECT connector_id, ${countersHaveInstance ? "connector_instance_id," : ""} stream, max_version
         FROM version_counter
        ORDER BY connector_id, stream`
      )
      .all<VersionCounterRow>();
    const bindings = raw
      .prepare(
        `SELECT blob_id, connector_id, ${bindingsHaveInstance ? "connector_instance_id," : ""} stream, record_key, json_path
         FROM blob_bindings
        ORDER BY blob_id, connector_id, stream, record_key, json_path`
      )
      .all<BlobBindingRow>();
    raw.exec(`
      DROP TABLE records;
      CREATE TABLE records (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        connector_id  TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream        TEXT NOT NULL,
        record_key    TEXT NOT NULL,
        record_json   TEXT NOT NULL,
        emitted_at    TEXT NOT NULL,
        version       INTEGER NOT NULL DEFAULT 1,
        deleted       INTEGER NOT NULL DEFAULT 0,
        deleted_at    TEXT,
        UNIQUE(connector_instance_id, stream, record_key)
      );

      DROP TABLE record_changes;
      CREATE TABLE record_changes (
        connector_id  TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream        TEXT NOT NULL,
        record_key    TEXT NOT NULL,
        version       INTEGER NOT NULL,
        record_json   TEXT,
        emitted_at    TEXT NOT NULL,
        deleted       INTEGER NOT NULL DEFAULT 0,
        deleted_at    TEXT,
        PRIMARY KEY(connector_instance_id, stream, version)
      );

      DROP TABLE version_counter;
      CREATE TABLE version_counter (
        connector_id  TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream        TEXT NOT NULL,
        max_version   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(connector_instance_id, stream)
      );

      DROP TABLE blob_bindings;
      CREATE TABLE blob_bindings (
        blob_id       TEXT NOT NULL,
        connector_id  TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream        TEXT NOT NULL,
        record_key    TEXT NOT NULL,
        json_path     TEXT NOT NULL DEFAULT '@record',
        PRIMARY KEY(blob_id, connector_instance_id, stream, record_key, json_path),
        FOREIGN KEY(blob_id) REFERENCES blobs(blob_id),
        CHECK (json_path = '@record' OR substr(json_path, 1, 1) = '/')
      );
    `);

    copyRecordStorageRows(scope, raw, records, changes, counters, bindings);

    raw.exec(`
      CREATE INDEX IF NOT EXISTS idx_records_lookup ON records(connector_instance_id, stream, record_key);
      CREATE INDEX IF NOT EXISTS idx_records_version ON records(connector_instance_id, stream, version);
      CREATE INDEX IF NOT EXISTS idx_record_changes_record ON record_changes(connector_instance_id, stream, record_key, version);
      CREATE INDEX IF NOT EXISTS idx_blob_bindings_record ON blob_bindings(connector_instance_id, stream, record_key);
    `);

    return {
      backfilledRows:
        (recordsHaveInstance ? 0 : records.length) +
        (changesHaveInstance ? 0 : changes.length) +
        (countersHaveInstance ? 0 : counters.length) +
        (bindingsHaveInstance ? 0 : bindings.length),
      rebuilt: true,
    };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "record_storage_instance_columns", ...result });
  }
  return result;
}

function migrateBlobOriginInstanceColumn(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  addColumnIfMissing(raw, "blobs", "connector_instance_id", "TEXT");
  const rows = raw
    .prepare(
      `SELECT blob_id, connector_id, connector_instance_id
       FROM blobs
      WHERE connector_instance_id IS NULL OR trim(connector_instance_id) = ''
      ORDER BY connector_id, blob_id`
    )
    .all<BlobRow>();
  if (rows.length === 0) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const bindingInstance = raw.prepare(
    `SELECT connector_instance_id
       FROM blob_bindings
      WHERE blob_id = ? AND connector_id = ?
        AND connector_instance_id IS NOT NULL
        AND trim(connector_instance_id) <> ''
      ORDER BY connector_instance_id
      LIMIT 1`
  );
  const update = raw.prepare("UPDATE blobs SET connector_instance_id = ? WHERE blob_id = ?");
  const legacyInstanceIds = new Map<string, string>();
  const migration = raw.transaction(() => {
    let backfilledRows = 0;
    for (const row of rows) {
      const binding = bindingInstance.get<ConnectorInstanceIdRow>(row.blob_id, row.connector_id);
      let connectorInstanceId =
        typeof binding?.connector_instance_id === "string" ? binding.connector_instance_id.trim() : "";
      if (!connectorInstanceId) {
        if (!legacyInstanceIds.has(row.connector_id)) {
          legacyInstanceIds.set(row.connector_id, defaultConnectorInstanceIdForBackfill(scope, raw, row.connector_id));
        }
        connectorInstanceId = getMappedValue(legacyInstanceIds, row.connector_id);
      }
      update.run(connectorInstanceId, row.blob_id);
      backfilledRows += 1;
    }
    return { backfilledRows, rebuilt: false };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "blob_origin_instance_column", ...result });
  }
  return result;
}

function migrateLexicalSearchInstanceColumns(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  const indexHasInstance = hasTableColumn(raw, "lexical_search_index", "connector_instance_id");
  const metaHasInstance = hasTableColumn(raw, "lexical_search_meta", "connector_instance_id");
  if (indexHasInstance && metaHasInstance) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const migration = raw.transaction(() => {
    const indexRows = raw
      .prepare(
        `SELECT connector_id, ${indexHasInstance ? "connector_instance_id," : ""} stream, record_key, field, text
         FROM lexical_search_index
        ORDER BY connector_id, stream, record_key, field`
      )
      .all<LexicalIndexRow>();
    const metaRows = raw
      .prepare(
        `SELECT connector_id, ${metaHasInstance ? "connector_instance_id," : ""} stream, fields_fingerprint, updated_at
         FROM lexical_search_meta
        ORDER BY connector_id, stream`
      )
      .all<LexicalMetaRow>();
    const instanceIds = new Map<string, string>();
    const resolveInstanceId = (row: ConnectorScopedRow): string => {
      if (typeof row.connector_instance_id === "string" && row.connector_instance_id.trim()) {
        return row.connector_instance_id.trim();
      }
      if (!instanceIds.has(row.connector_id)) {
        instanceIds.set(row.connector_id, defaultConnectorInstanceIdForBackfill(scope, raw, row.connector_id));
      }
      return getMappedValue(instanceIds, row.connector_id);
    };

    raw.exec(`
      DROP TABLE lexical_search_index;
      CREATE VIRTUAL TABLE lexical_search_index USING fts5(
        connector_id UNINDEXED,
        connector_instance_id UNINDEXED,
        stream       UNINDEXED,
        record_key   UNINDEXED,
        field        UNINDEXED,
        text,
        tokenize = 'unicode61'
      );

      DROP TABLE lexical_search_meta;
      CREATE TABLE lexical_search_meta (
        connector_id        TEXT NOT NULL,
        connector_instance_id TEXT NOT NULL,
        stream              TEXT NOT NULL,
        fields_fingerprint  TEXT NOT NULL,
        updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY(connector_instance_id, stream)
      );
    `);

    const insertIndex = raw.prepare(
      `INSERT INTO lexical_search_index(connector_id, connector_instance_id, stream, record_key, field, text)
       VALUES(?, ?, ?, ?, ?, ?)`
    );
    for (const row of indexRows) {
      insertIndex.run(row.connector_id, resolveInstanceId(row), row.stream, row.record_key, row.field, row.text);
    }

    const insertMeta = raw.prepare(
      `INSERT INTO lexical_search_meta(connector_id, connector_instance_id, stream, fields_fingerprint, updated_at)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
         connector_id = excluded.connector_id,
         fields_fingerprint = excluded.fields_fingerprint,
         updated_at = excluded.updated_at`
    );
    for (const row of metaRows) {
      insertMeta.run(row.connector_id, resolveInstanceId(row), row.stream, row.fields_fingerprint, row.updated_at);
    }

    return {
      backfilledRows: (indexHasInstance ? 0 : indexRows.length) + (metaHasInstance ? 0 : metaRows.length),
      rebuilt: true,
    };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "lexical_search_instance_columns", ...result });
  }
  return result;
}

function migrateConnectorDetailGapInstanceColumns(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  // A recovery lease is distinct from a recovery attempt. A pre-lease schema
  // can contain interrupted work with no owner tuple; schema bootstrap is the
  // one bounded point that converts that legacy state back to retryable work.
  // Deployment requires zero active runs and a single-version restart, so this
  // is not a mixed-version compatibility protocol.
  const needsLeaseMigration = ["lease_run_id", "lease_id", "lease_attempted", "lease_expires_at"].some(
    (column) => !hasTableColumn(raw, "connector_detail_gaps", column)
  );
  if (needsLeaseMigration) {
    const activeRuns = raw.prepare("SELECT COUNT(*) AS count FROM controller_active_runs").get<SqliteCountRow>();
    if (Number(activeRuns?.count ?? 0) > 0) {
      throw new Error(
        "detail-gap lease migration requires zero active connector runs; drain runs and perform a single-version restart"
      );
    }
  }
  addColumnIfMissing(raw, "connector_detail_gaps", "lease_run_id", "TEXT");
  addColumnIfMissing(raw, "connector_detail_gaps", "lease_id", "TEXT");
  addColumnIfMissing(raw, "connector_detail_gaps", "lease_attempted", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_detail_gaps", "lease_expires_at", "TEXT");
  // Additive, nullable, never backfilled: NULL = legacy / unclassified keeps its old eligibility.
  addColumnIfMissing(raw, "connector_detail_gaps", "retryable", "INTEGER");
  const legacyLeaseLess = raw
    .prepare(`
    UPDATE connector_detail_gaps
    SET status = 'pending', lease_attempted = 0
    WHERE status = 'in_progress'
      AND lease_run_id IS NULL AND lease_id IS NULL AND lease_expires_at IS NULL
  `)
    .run();
  if (legacyLeaseLess.changes > 0 && typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({
      backfilledRows: legacyLeaseLess.changes,
      name: "connector_detail_gap_legacy_lease_reclaim",
      rebuilt: false,
    });
  }
  const hasInstance = hasTableColumn(raw, "connector_detail_gaps", "connector_instance_id");
  if (!hasInstance) {
    addColumnIfMissing(raw, "connector_detail_gaps", "connector_instance_id", "TEXT");
    const rows = raw
      .prepare("SELECT gap_id, connector_id FROM connector_detail_gaps ORDER BY gap_id")
      .all<ConnectorIdRow>();
    const instanceIds = new Map<string, string>();
    const resolveInstanceId = (connectorId: string): string => {
      if (!instanceIds.has(connectorId)) {
        instanceIds.set(connectorId, defaultConnectorInstanceIdForBackfill(scope, raw, connectorId));
      }
      return getMappedValue(instanceIds, connectorId);
    };
    const update = raw.prepare("UPDATE connector_detail_gaps SET connector_instance_id = ? WHERE gap_id = ?");
    for (const row of rows) {
      update.run(resolveInstanceId(row.connector_id), row.gap_id);
    }
    if (typeof opts.onSchemaMigration === "function") {
      opts.onSchemaMigration({
        backfilledRows: rows.length,
        name: "connector_detail_gap_instance_columns",
        rebuilt: false,
      });
    }
  }

  // Drop the identity index BEFORE reconciling duplicates so the DELETE below
  // can collapse rows that would violate the new (locator-free) identity, then
  // recreate it. The new identity excludes the volatile locator when a
  // record_key is present, so pre-existing rows that differ ONLY in
  // detail_locator_json (the locator-schema-drift orphan class) now collide.
  raw.exec("DROP INDEX IF EXISTS uniq_connector_detail_gaps_identity");

  // Reconcile pre-existing duplicate rows under the NEW identity. Keep the most
  // resolved sibling per identity group (terminal > recovered > in_progress >
  // pending, then newest updated_at, then gap_id for determinism) and delete the
  // rest. This closes the immortal orphan pending rows: when the same record was
  // recovered/terminalized under a new-shape locator, the stale old-shape pending
  // row is provably redundant and removed. NULL grant_id / parent_stream /
  // record_key are ifnull-normalized so NULLs are not a uniqueness loophole.
  const reconciled = raw
    .prepare(`
    DELETE FROM connector_detail_gaps
    WHERE gap_id IN (
      SELECT gap_id FROM (
        SELECT gap_id,
          ROW_NUMBER() OVER (
            PARTITION BY connector_instance_id, ifnull(grant_id, ''), stream, ifnull(parent_stream, ''),
              CASE WHEN nullif(record_key, '') IS NOT NULL THEN 'key:' || record_key ELSE 'loc:' || ifnull(detail_locator_json, '') END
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
      )
      WHERE rank > 1
    )
  `)
    .run();
  if (reconciled.changes > 0 && typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({
      backfilledRows: reconciled.changes,
      name: "connector_detail_gap_locator_identity_reconcile",
      rebuilt: false,
    });
  }

  raw.exec(`
DROP INDEX IF EXISTS idx_connector_detail_gaps_pending;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_connector_detail_gaps_identity
  ON connector_detail_gaps(connector_instance_id, ifnull(grant_id, ''), stream, ifnull(parent_stream, ''), CASE WHEN nullif(record_key, '') IS NOT NULL THEN 'key:' || record_key ELSE 'loc:' || ifnull(detail_locator_json, '') END);
CREATE INDEX IF NOT EXISTS idx_connector_detail_gaps_pending
  ON connector_detail_gaps(connector_instance_id, grant_id, status, stream, next_attempt_after);
-- Newest pending retryable gap per stream (latestPendingGapReasonsByStream):
-- the order is the winner order, so each stream's read stops at its first row.
CREATE INDEX IF NOT EXISTS idx_connector_detail_gaps_latest_pending
  ON connector_detail_gaps(connector_id, connector_instance_id, stream, julianday(COALESCE(last_attempt_at, updated_at)) DESC, gap_id DESC)
  WHERE status = 'pending' AND (retryable IS NULL OR retryable <> 0);
`);
}

function migrateSchedulerInstanceColumns(scope: SystemScope, raw: SqliteDatabase) {
  requireSystemScope(scope);
  // This entire migration operates on the legacy scheduler_run_history
  // table name (drop/recreate by that name, below) and predates the
  // run_history generalization. A DB that never had scheduler_run_history
  // at all — every fresh install, since SCHEMA now creates run_history
  // directly — has nothing for this function to do; run_history's own
  // connector_instance_id/schedule/active-run instance columns are already
  // correct in that case (SCHEMA declares them NOT NULL from the start).
  const legacyHistoryTableExists = raw
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduler_run_history'")
    .get();
  if (!legacyHistoryTableExists) {
    return;
  }

  const schedulesHaveInstance = hasTableColumn(raw, "connector_schedules", "connector_instance_id");
  const activeRunsHaveInstance = hasTableColumn(raw, "controller_active_runs", "connector_instance_id");
  const historyHaveInstance = hasTableColumn(raw, "scheduler_run_history", "connector_instance_id");
  const lastRunHaveInstance = hasTableColumn(raw, "scheduler_last_run_times", "connector_instance_id");
  if (schedulesHaveInstance && activeRunsHaveInstance && historyHaveInstance && lastRunHaveInstance) {
    return;
  }

  raw.transaction(() => {
    const schedules = raw
      .prepare(
        `SELECT ${schedulesHaveInstance ? "connector_instance_id," : ""} connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at FROM connector_schedules ORDER BY connector_id`
      )
      .all<ScheduleRow>();
    const activeRuns = raw
      .prepare(
        `SELECT ${activeRunsHaveInstance ? "connector_instance_id," : ""} connector_id, run_id, trace_id, scenario_id, started_at FROM controller_active_runs ORDER BY connector_id`
      )
      .all<ActiveRunRow>();
    const history = raw
      .prepare(
        `SELECT id, ${historyHaveInstance ? "connector_instance_id," : ""} connector_id, source_json, status, records_emitted, reported_records_emitted, checkpoint_summary_json, known_gaps_json, connector_error_json, run_id, trace_id, failure_reason, terminal_reason, started_at, completed_at, error, attempt FROM scheduler_run_history ORDER BY id`
      )
      .all<SchedulerHistoryRow>();
    const lastRuns = raw
      .prepare(
        `SELECT ${lastRunHaveInstance ? "connector_instance_id," : ""} connector_id, last_run_time_ms, updated_at FROM scheduler_last_run_times ORDER BY connector_id`
      )
      .all<LastRunRow>();
    const instanceIds = new Map<string, string>();
    const resolveInstanceId = (row: ConnectorScopedRow): string => {
      if (typeof row.connector_instance_id === "string" && row.connector_instance_id.trim()) {
        return row.connector_instance_id.trim();
      }
      if (!instanceIds.has(row.connector_id)) {
        instanceIds.set(row.connector_id, defaultConnectorInstanceIdForBackfill(scope, raw, row.connector_id));
      }
      return getMappedValue(instanceIds, row.connector_id);
    };

    raw.exec(`
DROP TABLE connector_schedules;
CREATE TABLE connector_schedules (
  connector_instance_id TEXT PRIMARY KEY,
  connector_id      TEXT NOT NULL,
  interval_seconds  INTEGER NOT NULL,
  jitter_seconds    INTEGER NOT NULL DEFAULT 0,
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  generation        TEXT NOT NULL DEFAULT '',
  owner_assisted    INTEGER NOT NULL DEFAULT 0
);

DROP TABLE controller_active_runs;
CREATE TABLE controller_active_runs (
  connector_instance_id TEXT PRIMARY KEY,
  connector_id  TEXT NOT NULL,
  run_id        TEXT NOT NULL UNIQUE,
  trace_id      TEXT NOT NULL,
  scenario_id   TEXT NOT NULL,
  started_at    TEXT NOT NULL
);

DROP TABLE scheduler_run_history;
CREATE TABLE scheduler_run_history (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  connector_instance_id      TEXT NOT NULL,
  connector_id               TEXT NOT NULL,
  source_json                TEXT NOT NULL,
  status                     TEXT NOT NULL,
  records_emitted            INTEGER NOT NULL DEFAULT 0,
  reported_records_emitted   INTEGER,
  checkpoint_summary_json    TEXT,
  known_gaps_json            TEXT NOT NULL DEFAULT '[]',
  connector_error_json       TEXT,
  run_id                     TEXT,
  trace_id                   TEXT,
  failure_reason             TEXT,
  terminal_reason            TEXT,
  started_at                 TEXT NOT NULL,
  completed_at               TEXT NOT NULL,
  error                      TEXT,
  attempt                    INTEGER NOT NULL
);

DROP TABLE scheduler_last_run_times;
CREATE TABLE scheduler_last_run_times (
  connector_instance_id TEXT PRIMARY KEY,
  connector_id       TEXT NOT NULL,
  last_run_time_ms   INTEGER NOT NULL,
  updated_at         TEXT NOT NULL
);
`);

    const insertSchedule = raw.prepare(
      "INSERT INTO connector_schedules(connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)"
    );
    for (const row of schedules) {
      insertSchedule.run(
        resolveInstanceId(row),
        row.connector_id,
        row.interval_seconds,
        row.jitter_seconds,
        row.enabled,
        row.created_at,
        row.updated_at
      );
    }
    const insertActiveRun = raw.prepare(
      "INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at) VALUES(?, ?, ?, ?, ?, ?)"
    );
    for (const row of activeRuns) {
      insertActiveRun.run(
        resolveInstanceId(row),
        row.connector_id,
        row.run_id,
        row.trace_id,
        row.scenario_id,
        row.started_at
      );
    }
    const insertHistory = raw.prepare(
      "INSERT INTO scheduler_run_history(id, connector_instance_id, connector_id, source_json, status, records_emitted, reported_records_emitted, checkpoint_summary_json, known_gaps_json, connector_error_json, run_id, trace_id, failure_reason, terminal_reason, started_at, completed_at, error, attempt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (const row of history) {
      insertHistory.run(
        row.id,
        resolveInstanceId(row),
        row.connector_id,
        row.source_json,
        row.status,
        row.records_emitted,
        row.reported_records_emitted,
        row.checkpoint_summary_json,
        row.known_gaps_json,
        row.connector_error_json,
        row.run_id,
        row.trace_id,
        row.failure_reason,
        row.terminal_reason,
        row.started_at,
        row.completed_at,
        row.error,
        row.attempt
      );
    }
    const insertLastRun = raw.prepare(
      "INSERT INTO scheduler_last_run_times(connector_instance_id, connector_id, last_run_time_ms, updated_at) VALUES(?, ?, ?, ?)"
    );
    for (const row of lastRuns) {
      insertLastRun.run(resolveInstanceId(row), row.connector_id, row.last_run_time_ms, row.updated_at);
    }
  })();

  raw.exec(`
DROP INDEX IF EXISTS idx_scheduler_run_history_connector_completed;
CREATE INDEX IF NOT EXISTS idx_controller_active_runs_run_id ON controller_active_runs(run_id);
CREATE INDEX IF NOT EXISTS idx_scheduler_run_history_connector_completed ON scheduler_run_history(connector_instance_id, completed_at, id);
`);
}

// Widen `connector_maintenance_cursor.name`'s CHECK to admit the
// `run_history_backfill` cursor row alongside the existing
// `connector_summary_evidence` one. SQLite has no ALTER-CHECK; rebuild the
// table (it holds at most one scheduling row per stage, never owner data)
// and copy through unchanged. No-op once the CHECK already admits both
// names.
function migrateConnectorMaintenanceCursorNameCheck(raw: SqliteDatabase): void {
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_maintenance_cursor'`)
    .get<SqliteMasterRow>();
  if (!table?.sql || table.sql.includes("run_history_backfill")) {
    return;
  }

  raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_maintenance_cursor RENAME TO connector_maintenance_cursor_old_name_check;

      CREATE TABLE connector_maintenance_cursor (
        name                         TEXT PRIMARY KEY CHECK(name IN ('connector_summary_evidence', 'run_history_backfill')),
        resume_after_id              TEXT,
        updated_at                   TEXT NOT NULL,
        generation                   INTEGER NOT NULL DEFAULT 0,
        lease_token                  TEXT,
        lease_expires_at             TEXT
      );

      INSERT INTO connector_maintenance_cursor(
        name, resume_after_id, updated_at, generation, lease_token, lease_expires_at
      )
      SELECT name, resume_after_id, updated_at, generation, lease_token, lease_expires_at
      FROM connector_maintenance_cursor_old_name_check;

      DROP TABLE connector_maintenance_cursor_old_name_check;
    `);
  })();
}

// Rename `scheduler_run_history` -> `run_history` and add the columns the
// generalized run-grain writer needs (`trigger_kind`, `facts_json`,
// nullable `completed_at`/`run_id`/`attempt` default). A pure rename plus
// `ADD COLUMN` is safe and lossless — no row data changes shape. Guarded
// so it is a no-op once the legacy table no longer exists (fresh installs
// get `run_history` directly from SCHEMA; a DB already migrated has
// nothing left under the old name).
//
// The legacy-table check MUST come first, ahead of any `run_history`
// existence check: SCHEMA's own `CREATE TABLE IF NOT EXISTS run_history`
// always runs earlier in `initDb` (it is one monolithic exec'd string),
// so on a DB that still has `scheduler_run_history`, SCHEMA will have
// already created a second, EMPTY `run_history` table by the time this
// function runs. If this function bailed out on `run_history` existing,
// the real data would be stranded under the old name forever. Instead,
// drop that empty placeholder (verified empty first — see below) and
// proceed with the rename.
// SECOND LIVE CANARY REVISE (2026-07-30): an interrupted migration attempt
// can leave a database with BOTH scheduler_run_history (still receiving
// live scheduler writes from a rolled-back-to older revision that has no
// idea run_history/the rename ever existed) AND a non-empty run_history
// (frozen at whatever the interrupted candidate's brief live window
// produced). Genuine, provable, lossless-mergeable state, not an anomaly
// to refuse — see the Postgres twin
// (reconcilePostgresLegacySchedulerRunHistory, server/postgres-storage.ts)
// for the full incident/design rationale; this is its SQLite mirror.
// scheduler_run_history's own numeric `id` values are NEVER reused (they
// collide with run_history's own id sequence on a real interrupted
// migration — confirmed live).
//
// Crash/idempotency: raw.transaction() wraps the caller's entire
// migrateRunHistoryRename body (this function included) — SQLite commits
// or rolls back the whole thing atomically, so table existence itself is
// the only idempotency marker needed, exactly as on Postgres.
function reconcileLegacySchedulerRunHistory(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  const rhNullCountBefore = (
    raw.prepare("SELECT COUNT(*) AS n FROM run_history WHERE run_id IS NULL").get() as { n: number }
  ).n;

  // Composite-identity rows (run_id IS NOT NULL): reuse the exact upsert
  // contract insert-run-history.sql already defines for this conflict
  // shape. FOURTH-PASS GATE FIX (2026-07-30): pre-deduplicate the source
  // by (run_id, connector_instance_id), keeping only the highest `id`
  // (the latest write) per pair — the same "scheduler's newer write wins"
  // semantics this merge already establishes for the cross-table overlap
  // case, extended to a duplicate composite key WITHIN scheduler_run_history
  // itself (structurally reachable: the pre-generalization scheduler
  // writer does a plain INSERT with no ON CONFLICT clause at all, so a
  // retried/duplicate scheduled-run completion can produce this shape).
  // SQLite's own INSERT ... SELECT ... ON CONFLICT DO UPDATE does not
  // throw on duplicate source rows the way Postgres does (verified: it
  // applies them in source order, last one wins) — this dedup is added
  // here anyway for defense-in-depth and cross-backend consistency,
  // rather than relying on that undocumented, backend-specific tolerance.
  raw.exec(`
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
  started_at, completed_at, error, attempt, 1
FROM (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY run_id, connector_instance_id ORDER BY id DESC
  ) AS rn
  FROM scheduler_run_history
  WHERE run_id IS NOT NULL
) deduped
WHERE rn = 1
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
  scheduler_managed = 1;
`);

  // run_id IS NULL rows always insert as new rows (never conflict under a
  // WHERE run_id IS NOT NULL partial unique index) — exactly once, since
  // this whole function only ever runs inside the caller's single
  // all-or-nothing transaction.
  raw.exec(`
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
  started_at, completed_at, error, attempt, 1
FROM scheduler_run_history
WHERE run_id IS NULL
ORDER BY id ASC;
`);

  // Verify the invariant before the caller is permitted to drop
  // scheduler_run_history — see the Postgres twin's identical comment for
  // the full reasoning (composite-identity existence check for run_id IS
  // NOT NULL rows; before/after NULL-count delta for run_id IS NULL rows).
  const unreconciledNamed = raw
    .prepare(
      `SELECT COUNT(*) AS n
       FROM scheduler_run_history srh
       WHERE srh.run_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM run_history rh
           WHERE rh.run_id = srh.run_id AND rh.connector_instance_id = srh.connector_instance_id
         )`
    )
    .get() as { n: number };
  if (unreconciledNamed.n > 0) {
    throw new Error(
      `reconcileLegacySchedulerRunHistory: ${unreconciledNamed.n} scheduler_run_history row(s) with a run_id could not be verified present in run_history after the merge — refusing to drop scheduler_run_history with unreconciled data. This should never happen (the merge INSERT above covers every run_id IS NOT NULL row); investigate before retrying.`
    );
  }

  const rhNullCountAfter = (
    raw.prepare("SELECT COUNT(*) AS n FROM run_history WHERE run_id IS NULL").get() as { n: number }
  ).n;
  const srhNullCount = (
    raw.prepare("SELECT COUNT(*) AS n FROM scheduler_run_history WHERE run_id IS NULL").get() as { n: number }
  ).n;
  const nullRowsAddedByThisMerge = rhNullCountAfter - rhNullCountBefore;
  if (nullRowsAddedByThisMerge !== srhNullCount) {
    throw new Error(
      `reconcileLegacySchedulerRunHistory: this merge added ${nullRowsAddedByThisMerge} run_id-IS-NULL row(s) to run_history but scheduler_run_history has ${srhNullCount} — refusing to drop scheduler_run_history with unreconciled data. This should never happen (the merge INSERT above is unconditional and unfiltered); investigate before retrying.`
    );
  }
}

function migrateRunHistoryRename(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  const legacyExists = raw
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduler_run_history'")
    .get();
  if (!legacyExists) {
    return;
  }

  raw.transaction(() => {
    const staleEmptyRunHistory = raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_history'")
      .get();
    if (staleEmptyRunHistory) {
      const rowCount = raw.prepare("SELECT COUNT(*) AS n FROM run_history").get() as { n: number };
      if (rowCount.n > 0) {
        // Interrupted-migration state: both tables carry real data.
        // Reconcile losslessly rather than refuse — see
        // reconcileLegacySchedulerRunHistory's own header. run_history
        // already carries the full current column set (it exists and is
        // non-empty, so its own CREATE TABLE IF NOT EXISTS or an earlier
        // completed rename already established it) — only the merge and
        // the legacy DROP are needed here.
        reconcileLegacySchedulerRunHistory(scope, raw);
        raw.exec("DROP TABLE scheduler_run_history;");
        return;
      }
      raw.exec("DROP TABLE run_history;");
    }
    raw.exec("ALTER TABLE scheduler_run_history RENAME TO run_history;");
    addColumnIfMissing(raw, "run_history", "trigger_kind", "TEXT");
    addColumnIfMissing(raw, "run_history", "facts_json", "TEXT");
    // Every pre-existing row was written exclusively by the scheduler's own
    // appendRunHistory (the generalized writer did not exist yet) — mark
    // them scheduler_managed=1 so cadence/backoff readers keep seeing
    // exactly the rows they saw before this migration.
    addColumnIfMissing(raw, "run_history", "scheduler_managed", "INTEGER NOT NULL DEFAULT 1");

    // completed_at nullability is repaired separately by
    // migrateRunHistoryCompletedAtNullable, called unconditionally (not
    // gated on legacyExists) right after this function — see that
    // function's own header for why the repair cannot live inside this
    // legacy-table-gated branch.
    raw.exec(`
DROP INDEX IF EXISTS idx_scheduler_run_history_connector_completed;
CREATE INDEX IF NOT EXISTS idx_run_history_connector_completed
  ON run_history(connector_id, completed_at, id);
CREATE INDEX IF NOT EXISTS idx_run_history_instance_latest
  ON run_history(connector_instance_id, (COALESCE(completed_at, started_at)) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_history_instance_inserted
  ON run_history(connector_instance_id, id DESC) WHERE status <> 'skipped';
`);
  })();

  // Separate, non-transactional step, mirroring the original migration's
  // shape. run_id alone is NOT globally unique — two different
  // connections can legitimately share a run_id (confirmed live; see
  // openspec/changes/run-history-backfill-list-cutover) — so the real
  // identity, and the only key this index can be built on without
  // colliding on legitimate historical data, is (run_id,
  // connector_instance_id). Unlike the bare-run_id index this replaces,
  // this one is NOT wrapped in a swallow-and-log try/catch: a duplicate
  // (run_id, connector_instance_id) pair would mean a genuine data
  // anomaly (the same connection's same run recorded twice under
  // different rows), which must fail the migration loudly rather than
  // leave the writer's ON CONFLICT target unindexed and silently
  // degraded.
  raw.exec(`
DROP INDEX IF EXISTS uniq_run_history_run_id;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_run_history_run_id_instance
  ON run_history(run_id, connector_instance_id) WHERE run_id IS NOT NULL;
`);
}

// REVISE fix (fleet-migration gap, 2026-07-30 second gate pass): the
// completed_at nullable repair e44bf3391 added lived INSIDE
// migrateRunHistoryRename's `legacyExists`-gated branch, which returns
// immediately once `scheduler_run_history` no longer exists. A database
// whose scheduler_run_history -> run_history rename already executed
// under an EARLIER deployment of this migration (i.e. before e44bf3391
// shipped the completed_at fix) is permanently stuck on the legacy NOT
// NULL constraint: the repair's own guard (`legacyExists`) is false by
// the time that fix ships, so the repair never reaches it, and every
// run.started write throws forever on that database. This is a distinct,
// unconditional repair: it runs whenever `run_history` exists and its
// completed_at column is still NOT NULL, independent of whether
// scheduler_run_history exists. SQLite has no ALTER COLUMN; rebuild the
// table with the fresh-install (nullable-completed_at) column defs, copy
// every row by explicit column list (preserving `id` exactly — callers
// order by it as a tie-breaker), drop the old table, rename the rebuild
// into place. Idempotent (a second run finds completed_at already
// nullable and no-ops); a no-op on fresh installs (run_history is
// created nullable from the start).
function migrateRunHistoryCompletedAtNullable(raw: SqliteDatabase): void {
  const runHistoryExists = raw
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_history'")
    .get();
  if (!runHistoryExists) {
    return;
  }
  const completedAtColumn = raw
    .prepare("SELECT \"notnull\" FROM pragma_table_info('run_history') WHERE name = 'completed_at'")
    .get() as { notnull: number } | undefined;
  if (!completedAtColumn?.notnull) {
    return;
  }
  raw.transaction(() => {
    raw.exec(`
CREATE TABLE run_history_new (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                     TEXT,
  connector_instance_id      TEXT NOT NULL,
  connector_id               TEXT NOT NULL,
  trigger_kind               TEXT,
  source_json                TEXT NOT NULL,
  status                     TEXT NOT NULL,
  records_emitted            INTEGER NOT NULL DEFAULT 0,
  reported_records_emitted   INTEGER,
  checkpoint_summary_json    TEXT,
  known_gaps_json            TEXT NOT NULL DEFAULT '[]',
  connector_error_json       TEXT,
  trace_id                   TEXT,
  failure_reason             TEXT,
  terminal_reason            TEXT,
  started_at                 TEXT NOT NULL,
  completed_at               TEXT,
  error                      TEXT,
  attempt                    INTEGER NOT NULL DEFAULT 1,
  facts_json                 TEXT,
  scheduler_managed          INTEGER NOT NULL DEFAULT 0
);
INSERT INTO run_history_new (
  id, run_id, connector_instance_id, connector_id, trigger_kind, source_json, status,
  records_emitted, reported_records_emitted, checkpoint_summary_json, known_gaps_json,
  connector_error_json, trace_id, failure_reason, terminal_reason, started_at,
  completed_at, error, attempt, facts_json, scheduler_managed
)
SELECT
  id, run_id, connector_instance_id, connector_id, trigger_kind, source_json, status,
  records_emitted, reported_records_emitted, checkpoint_summary_json, known_gaps_json,
  connector_error_json, trace_id, failure_reason, terminal_reason, started_at,
  completed_at, error, attempt, facts_json, scheduler_managed
FROM run_history;
DROP TABLE run_history;
ALTER TABLE run_history_new RENAME TO run_history;
`);
    // The rebuild drops every index the source table carried (SQLite does
    // not preserve indexes across a table rename-in-place substitution
    // here since run_history_new never had them) — recreate the indexes
    // this table is known to carry so a repair on an already-migrated
    // database does not silently lose them. The unique index is
    // (run_id, connector_instance_id), not run_id alone — run_id is NOT
    // globally unique (see migrateRunHistoryRename above and
    // openspec/changes/run-history-backfill-list-cutover) — and, unlike
    // the bare-run_id index this replaces, is NOT wrapped in a
    // swallow-and-log try/catch: a duplicate (run_id,
    // connector_instance_id) pair is a genuine data anomaly that must
    // fail this migration loudly.
    raw.exec(`
CREATE INDEX IF NOT EXISTS idx_run_history_connector_completed
  ON run_history(connector_id, completed_at, id);
CREATE INDEX IF NOT EXISTS idx_run_history_instance_latest
  ON run_history(connector_instance_id, (COALESCE(completed_at, started_at)) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_history_instance_inserted
  ON run_history(connector_instance_id, id DESC) WHERE status <> 'skipped';
CREATE UNIQUE INDEX IF NOT EXISTS uniq_run_history_run_id_instance
  ON run_history(run_id, connector_instance_id) WHERE run_id IS NOT NULL;
`);
  })();
}

// Reference tables that hold a direct `connector_instance_id` reference.
// Used by `migrateLegacyConnectorInstancesToDefaultAccount` to rewrite ids
// atomically when a legacy compatibility row is migrated to a deterministic
// default-account connection id.
const LEGACY_REWRITE_INSTANCE_REFERENCE_TABLES = [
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
  "scheduler_run_history",
  "scheduler_last_run_times",
  "device_source_instances",
];

interface LegacyConnectorMigrationContext {
  defaultBindingJson: string;
  deleteRow: SqliteStatement;
  existingTables: readonly string[];
  getDestination: SqliteStatement;
  raw: SqliteDatabase;
  renameDestination: SqliteStatement;
  updateDestination: SqliteStatement;
}

function rewriteLegacyTableReferences(raw: SqliteDatabase, table: string, oldId: string, destId: string): number {
  const conflictColumns = uniqueColumnsForTable(table);
  if (conflictColumns === null) {
    return raw
      .prepare(`UPDATE ${table} SET connector_instance_id = ? WHERE connector_instance_id = ?`)
      .run(destId, oldId).changes;
  }

  if (conflictColumns.length === 0) {
    const both = raw
      .prepare(
        `SELECT
         (SELECT 1 FROM ${table} WHERE connector_instance_id = ? LIMIT 1) AS legacy_present,
         (SELECT 1 FROM ${table} WHERE connector_instance_id = ? LIMIT 1) AS dest_present`
      )
      .get(oldId, destId);
    if (both?.legacy_present && both?.dest_present) {
      throw new Error(
        `Cannot migrate legacy connector_instance ${oldId} → ${destId}: both ids hold a row in ${table} keyed solely on connector_instance_id; manual reconciliation required.`
      );
    }
    if (both?.legacy_present) {
      return raw
        .prepare(`UPDATE ${table} SET connector_instance_id = ? WHERE connector_instance_id = ?`)
        .run(destId, oldId).changes;
    }
    return 0;
  }

  const keys = raw
    .prepare(`SELECT ${conflictColumns.join(", ")} FROM ${table} WHERE connector_instance_id = ?`)
    .all(oldId);
  for (const key of keys) {
    const values = conflictColumns.map((column) => key[column]);
    const conflictValues = values.flatMap((value) => [value, value]);
    const conflict = raw
      .prepare(
        `SELECT 1 FROM ${table}
        WHERE connector_instance_id = ?
          AND ${nullSafeSqliteWhere(conflictColumns)}
        LIMIT 1`
      )
      .get(destId, ...conflictValues);
    if (conflict) {
      throw new Error(
        `Cannot migrate legacy connector_instance ${oldId} → ${destId}: ${table} has a colliding row on (${conflictColumns.join(", ")}) = (${values.join(", ")}); manual reconciliation required.`
      );
    }
  }
  return raw.prepare(`UPDATE ${table} SET connector_instance_id = ? WHERE connector_instance_id = ?`).run(destId, oldId)
    .changes;
}

function rewriteLegacyConnectorReferences(
  raw: SqliteDatabase,
  existingTables: readonly string[],
  oldId: string,
  destId: string
): number {
  let rewrittenRows = 0;
  for (const table of existingTables) {
    rewrittenRows += rewriteLegacyTableReferences(raw, table, oldId, destId);
  }
  return rewrittenRows;
}

function rewriteLegacyConnectorReferencesAfterRename(
  raw: SqliteDatabase,
  existingTables: readonly string[],
  oldId: string,
  newId: string
): number {
  let rewrittenRows = 0;
  for (const table of existingTables) {
    rewrittenRows += raw
      .prepare(`UPDATE ${table} SET connector_instance_id = ? WHERE connector_instance_id = ?`)
      .run(newId, oldId).changes;
  }
  return rewrittenRows;
}

/**
 * The vectors in the sqlite-vec table keep the old connection id, so search does not find them. The saved
 * position moves with the connection and would hide that: ask for a full check, which embeds them again.
 */
function askFullSemanticCheck(scope: SystemScope, raw: SqliteDatabase, connectorInstanceId: string): void {
  requireSystemScope(scope);
  const now = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, operator_parked, needs_full_check, marks_since_full_check)
       SELECT connector_instance_id, connector_id, stream, 1, ?, 1, 0, 1, 0 FROM semantic_search_meta WHERE connector_instance_id = ?
       UNION
       SELECT connector_instance_id, connector_id, stream, 1, ?, 1, 0, 1, 0 FROM semantic_search_backfill_progress WHERE connector_instance_id = ?
       ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
         dirty = 1, needs_full_check = 1, revision = revision + 1, marks_since_full_check = 0`
    )
    .run(now, connectorInstanceId, now, connectorInstanceId);
}

function rewriteLegacyConnectorInstance(
  scope: SystemScope,
  context: LegacyConnectorMigrationContext,
  legacy: LegacyInstanceRow
): { rewrittenInstanceCount: number; rewrittenRows: number } {
  requireSystemScope(scope);
  const oldId = legacy.connector_instance_id;
  const newId = canonicalConnectorInstanceId(legacy.owner_subject_id, legacy.connector_id, "account", "default");
  const now = new Date().toISOString();
  const destination = context.getDestination.get<AccountDestinationRow>(legacy.owner_subject_id, legacy.connector_id);

  if (destination && destination.connector_instance_id === oldId) {
    context.updateDestination.run(context.defaultBindingJson, now, oldId);
    return { rewrittenInstanceCount: 1, rewrittenRows: 0 };
  }

  if (!destination) {
    if (oldId === newId) {
      context.updateDestination.run(context.defaultBindingJson, now, oldId);
      return { rewrittenInstanceCount: 1, rewrittenRows: 0 };
    }
    const conflict = context.raw
      .prepare("SELECT 1 FROM connector_instances WHERE connector_instance_id = ? LIMIT 1")
      .get(newId);
    if (conflict) {
      throw new Error(
        `Cannot migrate legacy connector_instance ${oldId} → ${newId}: destination id already exists for a non-default-account row.`
      );
    }
    context.renameDestination.run(newId, context.defaultBindingJson, now, oldId);
    const rewrittenRows = rewriteLegacyConnectorReferencesAfterRename(
      context.raw,
      context.existingTables,
      oldId,
      newId
    );
    askFullSemanticCheck(scope, context.raw, newId);
    return { rewrittenInstanceCount: 1, rewrittenRows };
  }

  const rewrittenRows = rewriteLegacyConnectorReferences(
    context.raw,
    context.existingTables,
    oldId,
    destination.connector_instance_id
  );
  askFullSemanticCheck(scope, context.raw, destination.connector_instance_id);
  context.deleteRow.run(oldId);
  return { rewrittenInstanceCount: 1, rewrittenRows };
}

function migrateLegacyConnectorInstancesToDefaultAccount(
  scope: SystemScope,
  raw: SqliteDatabase,
  opts: MigrationOptions = {}
) {
  requireSystemScope(scope);
  if (!hasTableColumn(raw, "connector_instances", "source_kind")) {
    return { rewrittenInstanceCount: 0, rewrittenRows: 0 };
  }

  const legacyRows = raw
    .prepare(
      `SELECT connector_instance_id, owner_subject_id, connector_id, display_name, status, created_at, updated_at, revoked_at
       FROM connector_instances
      WHERE source_kind = 'legacy'
      ORDER BY connector_instance_id`
    )
    .all<LegacyInstanceRow>();
  if (legacyRows.length === 0) {
    return { rewrittenInstanceCount: 0, rewrittenRows: 0 };
  }

  const existingTables = LEGACY_REWRITE_INSTANCE_REFERENCE_TABLES.filter((table) =>
    hasTableColumn(raw, table, "connector_instance_id")
  );

  const migration = raw.transaction(() => {
    const getDestination = raw.prepare(
      `SELECT connector_instance_id, status, source_kind, source_binding_key
         FROM connector_instances
        WHERE owner_subject_id = ? AND connector_id = ? AND source_kind = 'account' AND source_binding_key = 'default'
        LIMIT 1`
    );
    const renameDestination = raw.prepare(
      `UPDATE connector_instances
          SET connector_instance_id = ?,
              source_kind = 'account',
              source_binding_key = 'default',
              source_binding_json = ?,
              updated_at = ?
        WHERE connector_instance_id = ?`
    );
    const updateDestination = raw.prepare(
      `UPDATE connector_instances
          SET source_kind = 'account',
              source_binding_key = 'default',
              source_binding_json = ?,
              updated_at = ?
        WHERE connector_instance_id = ?`
    );
    const deleteRow = raw.prepare("DELETE FROM connector_instances WHERE connector_instance_id = ?");

    const defaultBindingJson = stableJson({ kind: "default_account" });
    const context: LegacyConnectorMigrationContext = {
      defaultBindingJson,
      deleteRow,
      existingTables,
      getDestination,
      raw,
      renameDestination,
      updateDestination,
    };
    let rewrittenRows = 0;
    let rewrittenInstanceCount = 0;
    for (const legacy of legacyRows) {
      const result = rewriteLegacyConnectorInstance(scope, context, legacy);
      rewrittenRows += result.rewrittenRows;
      rewrittenInstanceCount += result.rewrittenInstanceCount;
    }

    return { rewrittenInstanceCount, rewrittenRows };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({
      backfilledRows: result.rewrittenRows,
      name: "legacy_connector_instances_to_default_account",
      rebuilt: false,
      rewrittenInstanceCount: result.rewrittenInstanceCount,
    });
  }
  return result;
}

function uniqueColumnsForTable(table: string): string[] | null {
  switch (table) {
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

function nullSafeSqliteWhere(columns: readonly string[]): string {
  return columns.map((column) => `(${column} = ? OR (${column} IS NULL AND ? IS NULL))`).join(" AND ");
}

function migrateConnectorInstancesSourceKindCheck(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_instances'`)
    .get<SqliteMasterRow>();
  if (!table?.sql?.includes("'legacy'")) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const remaining = raw
    .prepare(`SELECT COUNT(*) AS count FROM connector_instances WHERE source_kind = 'legacy'`)
    .get<SqliteCountRow>();
  if (Number(remaining?.count ?? 0) > 0) {
    throw new Error(
      `Cannot tighten connector_instances.source_kind CHECK: ${remaining?.count ?? 0} legacy connector instance rows remain.`
    );
  }

  const migration = raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_instances RENAME TO connector_instances_old_source_kind;
      DROP INDEX IF EXISTS idx_connector_instances_owner_connector_status;

      CREATE TABLE connector_instances (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id      TEXT NOT NULL,
        connector_id          TEXT NOT NULL,
        display_name          TEXT NOT NULL,
        status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
        source_kind           TEXT NOT NULL CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual')),
        source_binding_key    TEXT NOT NULL,
        source_binding_json   TEXT NOT NULL DEFAULT '{}',
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        revoked_at            TEXT,
        UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key),
        FOREIGN KEY(connector_id) REFERENCES connectors(connector_id) ON DELETE RESTRICT
      );

      INSERT INTO connector_instances(
        connector_instance_id,
        owner_subject_id,
        connector_id,
        display_name,
        status,
        source_kind,
        source_binding_key,
        source_binding_json,
        created_at,
        updated_at,
        revoked_at
      )
      SELECT
        connector_instance_id,
        owner_subject_id,
        connector_id,
        display_name,
        status,
        source_kind,
        source_binding_key,
        source_binding_json,
        created_at,
        updated_at,
        revoked_at
      FROM connector_instances_old_source_kind;

      DROP TABLE connector_instances_old_source_kind;
      CREATE INDEX IF NOT EXISTS idx_connector_instances_owner_connector_status
        ON connector_instances(owner_subject_id, connector_id, status);
    `);
    return {
      backfilledRows: 0,
      rebuilt: true,
    };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_instances_source_kind_check", ...result });
  }
  return result;
}

// Widen the connector_instances.source_kind CHECK to admit `browser_collector`
// alongside the existing account/local_device/manual kinds. A database created
// before the browser-collector enrollment primitive carries the narrower CHECK;
// rebuild the table so a `browser_collector` enrollment can persist. No-op once
// the constraint already names `browser_collector`. See
// add-browser-collector-enrollment-primitive design Decision 1/2.
function migrateConnectorInstancesSourceKindBrowserCollector(raw: SqliteDatabase, opts: MigrationOptions = {}) {
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_instances'`)
    .get<SqliteMasterRow>();
  if (!table?.sql || table.sql.includes("'browser_collector'")) {
    return { rebuilt: false };
  }

  const migration = raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_instances RENAME TO connector_instances_old_browser_collector;
      DROP INDEX IF EXISTS idx_connector_instances_owner_connector_status;

      CREATE TABLE connector_instances (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id      TEXT NOT NULL,
        connector_id          TEXT NOT NULL,
        display_name          TEXT NOT NULL,
        status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
        source_kind           TEXT NOT NULL CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual')),
        source_binding_key    TEXT NOT NULL,
        source_binding_json   TEXT NOT NULL DEFAULT '{}',
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        revoked_at            TEXT,
        UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key),
        FOREIGN KEY(connector_id) REFERENCES connectors(connector_id) ON DELETE RESTRICT
      );

      INSERT INTO connector_instances(
        connector_instance_id,
        owner_subject_id,
        connector_id,
        display_name,
        status,
        source_kind,
        source_binding_key,
        source_binding_json,
        created_at,
        updated_at,
        revoked_at
      )
      SELECT
        connector_instance_id,
        owner_subject_id,
        connector_id,
        display_name,
        status,
        source_kind,
        source_binding_key,
        source_binding_json,
        created_at,
        updated_at,
        revoked_at
      FROM connector_instances_old_browser_collector;

      DROP TABLE connector_instances_old_browser_collector;
      CREATE INDEX IF NOT EXISTS idx_connector_instances_owner_connector_status
        ON connector_instances(owner_subject_id, connector_id, status);
    `);
    return { rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_instances_source_kind_browser_collector", ...result });
  }
  return result;
}

// Widen the connector_instances.status CHECK to admit `draft` alongside the
// existing active/paused/revoked statuses. A database created before the
// static-secret owner-session connect path carries the narrower CHECK; rebuild
// the table so a `draft` instance can persist. No-op once the constraint
// already names `draft`. See add-static-secret-owner-session-connect-path
// design Decision 1.
function migrateConnectorInstancesStatusDraft(raw: SqliteDatabase, opts: MigrationOptions = {}) {
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_instances'`)
    .get<SqliteMasterRow>();
  if (!table?.sql || table.sql.includes("'draft'")) {
    return { rebuilt: false };
  }

  const migration = raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_instances RENAME TO connector_instances_old_status_draft;
      DROP INDEX IF EXISTS idx_connector_instances_owner_connector_status;

      CREATE TABLE connector_instances (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id      TEXT NOT NULL,
        connector_id          TEXT NOT NULL,
        display_name          TEXT NOT NULL,
        status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked', 'draft')),
        source_kind           TEXT NOT NULL CHECK (source_kind IN ('account', 'local_device', 'browser_collector', 'manual')),
        source_binding_key    TEXT NOT NULL,
        source_binding_json   TEXT NOT NULL DEFAULT '{}',
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        revoked_at            TEXT,
        UNIQUE(owner_subject_id, connector_id, source_kind, source_binding_key),
        FOREIGN KEY(connector_id) REFERENCES connectors(connector_id) ON DELETE RESTRICT
      );

      INSERT INTO connector_instances(
        connector_instance_id,
        owner_subject_id,
        connector_id,
        display_name,
        status,
        source_kind,
        source_binding_key,
        source_binding_json,
        created_at,
        updated_at,
        revoked_at
      )
      SELECT
        connector_instance_id,
        owner_subject_id,
        connector_id,
        display_name,
        status,
        source_kind,
        source_binding_key,
        source_binding_json,
        created_at,
        updated_at,
        revoked_at
      FROM connector_instances_old_status_draft;

      DROP TABLE connector_instances_old_status_draft;
      CREATE INDEX IF NOT EXISTS idx_connector_instances_owner_connector_status
        ON connector_instances(owner_subject_id, connector_id, status);
    `);
    return { rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_instances_status_draft", ...result });
  }
  return result;
}

// Widen the connector_instance_credentials.credential_kind CHECK to admit the
// sealed multi-field bundle and username/password pair shapes needed to migrate
// every static-secret connector off deployment-wide env vars. Existing rows are
// copied byte-for-byte; only the CHECK vocabulary changes.
function migrateConnectorCredentialKindCheck(raw: SqliteDatabase, opts: MigrationOptions = {}) {
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_instance_credentials'`)
    .get<SqliteMasterRow>();
  if (!table?.sql || (table.sql.includes("'secret_bundle'") && table.sql.includes("'username_password'"))) {
    return { rebuilt: false };
  }

  const migration = raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_instance_credentials RENAME TO connector_instance_credentials_old_kind;
      DROP INDEX IF EXISTS idx_connector_instance_credentials_owner_status;

      CREATE TABLE connector_instance_credentials (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id      TEXT NOT NULL,
        credential_kind       TEXT NOT NULL CHECK (credential_kind IN ('app_password', 'personal_access_token', 'secret_bundle', 'username_password')),
        sealed_secret         TEXT NOT NULL,
        fingerprint           TEXT,
        status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'rejected')),
        captured_at           TEXT NOT NULL,
        rotated_at            TEXT,
        revoked_at            TEXT,
        rejected_at           TEXT,
        rejection_reason      TEXT,
        FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
      );

      INSERT INTO connector_instance_credentials(
        connector_instance_id,
        owner_subject_id,
        credential_kind,
        sealed_secret,
        fingerprint,
        status,
        captured_at,
        rotated_at,
        revoked_at,
        rejected_at,
        rejection_reason
      )
      SELECT
        connector_instance_id,
        owner_subject_id,
        credential_kind,
        sealed_secret,
        fingerprint,
        status,
        captured_at,
        rotated_at,
        revoked_at,
        NULL,
        NULL
      FROM connector_instance_credentials_old_kind;

      DROP TABLE connector_instance_credentials_old_kind;
      CREATE INDEX IF NOT EXISTS idx_connector_instance_credentials_owner_status
        ON connector_instance_credentials(owner_subject_id, status);
    `);
    return { rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_credential_kind_check", ...result });
  }
  return result;
}

// Widen the connector_instance_credentials.status CHECK to preserve the
// provider-rejected lifecycle separately from owner revocation. The two
// rejected_* columns carry bounded non-secret repair evidence; sealed_secret is
// copied byte-for-byte.
function migrateConnectorCredentialStatusRejected(raw: SqliteDatabase, opts: MigrationOptions = {}) {
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_instance_credentials'`)
    .get<SqliteMasterRow>();
  if (!table?.sql) {
    return { rebuilt: false };
  }
  const columns = raw.prepare("PRAGMA table_info(connector_instance_credentials)").all<{ name: string }>();
  const columnNames = new Set(columns.map((column) => column.name));
  const hasRejectedStatus = table.sql.includes("'rejected'");
  const hasRejectedAt = columnNames.has("rejected_at");
  const hasRejectionReason = columnNames.has("rejection_reason");
  if (hasRejectedStatus && hasRejectedAt && hasRejectionReason) {
    return { rebuilt: false };
  }

  const rejectedAtSelect = hasRejectedAt ? "rejected_at" : "NULL";
  const rejectionReasonSelect = hasRejectionReason ? "rejection_reason" : "NULL";
  const migration = raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_instance_credentials RENAME TO connector_instance_credentials_old_status_rejected;
      DROP INDEX IF EXISTS idx_connector_instance_credentials_owner_status;

      CREATE TABLE connector_instance_credentials (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id      TEXT NOT NULL,
        credential_kind       TEXT NOT NULL CHECK (credential_kind IN ('app_password', 'personal_access_token', 'secret_bundle', 'username_password')),
        sealed_secret         TEXT NOT NULL,
        fingerprint           TEXT,
        status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'rejected')),
        captured_at           TEXT NOT NULL,
        rotated_at            TEXT,
        revoked_at            TEXT,
        rejected_at           TEXT,
        rejection_reason      TEXT,
        FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
      );

      INSERT INTO connector_instance_credentials(
        connector_instance_id,
        owner_subject_id,
        credential_kind,
        sealed_secret,
        fingerprint,
        status,
        captured_at,
        rotated_at,
        revoked_at,
        rejected_at,
        rejection_reason
      )
      SELECT
        connector_instance_id,
        owner_subject_id,
        credential_kind,
        sealed_secret,
        fingerprint,
        status,
        captured_at,
        rotated_at,
        revoked_at,
        ${rejectedAtSelect},
        ${rejectionReasonSelect}
      FROM connector_instance_credentials_old_status_rejected;

      DROP TABLE connector_instance_credentials_old_status_rejected;
      CREATE INDEX IF NOT EXISTS idx_connector_instance_credentials_owner_status
        ON connector_instance_credentials(owner_subject_id, status);
    `);
    return { rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_credential_status_rejected", ...result });
  }
  return result;
}

// Widen the connector_instance_credentials.credential_kind CHECK to admit
// 'access_token' and 'api_key' — the shapes needed to reach static-secret
// connectors (GroupMe, Steam, Jellyfin) whose manifest credential_capture.kind
// is neither an app password nor a generic PAT. Existing rows are copied
// byte-for-byte; only the CHECK vocabulary changes.
function migrateConnectorCredentialKindCheckAccessTokenApiKey(raw: SqliteDatabase, opts: MigrationOptions = {}) {
  const table = raw
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_instance_credentials'`)
    .get<SqliteMasterRow>();
  if (!table?.sql || (table.sql.includes("'access_token'") && table.sql.includes("'api_key'"))) {
    return { rebuilt: false };
  }

  const migration = raw.transaction(() => {
    raw.exec(`
      ALTER TABLE connector_instance_credentials RENAME TO connector_instance_credentials_old_kind_token;
      DROP INDEX IF EXISTS idx_connector_instance_credentials_owner_status;

      CREATE TABLE connector_instance_credentials (
        connector_instance_id TEXT PRIMARY KEY,
        owner_subject_id      TEXT NOT NULL,
        credential_kind       TEXT NOT NULL CHECK (credential_kind IN ('access_token', 'api_key', 'app_password', 'personal_access_token', 'secret_bundle', 'username_password')),
        sealed_secret         TEXT NOT NULL,
        fingerprint           TEXT,
        status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'rejected')),
        captured_at           TEXT NOT NULL,
        rotated_at            TEXT,
        revoked_at            TEXT,
        rejected_at           TEXT,
        rejection_reason      TEXT,
        FOREIGN KEY(connector_instance_id) REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE
      );

      INSERT INTO connector_instance_credentials(
        connector_instance_id,
        owner_subject_id,
        credential_kind,
        sealed_secret,
        fingerprint,
        status,
        captured_at,
        rotated_at,
        revoked_at,
        rejected_at,
        rejection_reason
      )
      SELECT
        connector_instance_id,
        owner_subject_id,
        credential_kind,
        sealed_secret,
        fingerprint,
        status,
        captured_at,
        rotated_at,
        revoked_at,
        rejected_at,
        rejection_reason
      FROM connector_instance_credentials_old_kind_token;

      DROP TABLE connector_instance_credentials_old_kind_token;
      CREATE INDEX IF NOT EXISTS idx_connector_instance_credentials_owner_status
        ON connector_instance_credentials(owner_subject_id, status);
    `);
    return { rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "connector_credential_kind_check_access_token_api_key", ...result });
  }
  return result;
}

// Boot-safe spine source schema migration (SQLite). Installs the
// `source_kind`/`source_id` columns and their index and drops the superseded
// `provider_id` column. Bounded, idempotent DDL only — it does NOT scan or
// rewrite `spine_events` rows.
//
// The per-row value backfill that previously lived here ran a full
// `SELECT … FROM spine_events` plus per-row `UPDATE` inside one transaction on
// every boot, never converging (legitimately sourceless events stay NULL). It
// now lives in an explicit operator maintenance script
// (`scripts/backfill-spine-source/`). NULL legacy `source_*` columns are
// tolerable because unfiltered summaries derive source from canonical event
// payloads or runtime actor fallback. The prior `user_version = 1` stamp gated
// nothing (the migration ran every boot
// regardless) and is removed to avoid implying convergence. See
// openspec/changes/harden-startup-data-backfills.
function migrateSpineSourceColumns(raw: SqliteDatabase, opts: MigrationOptions = {}): { droppedProviderId: boolean } {
  if (!tableColumns(raw, "spine_events").length) {
    return { droppedProviderId: false };
  }

  const hadProviderId = hasTableColumn(raw, "spine_events", "provider_id");
  const migration = raw.transaction(() => {
    addColumnIfMissing(raw, "spine_events", "source_kind", "TEXT");
    addColumnIfMissing(raw, "spine_events", "source_id", "TEXT");

    if (hadProviderId) {
      raw.exec("ALTER TABLE spine_events DROP COLUMN provider_id");
    }
    raw.exec(
      `CREATE INDEX IF NOT EXISTS idx_spine_events_source
        ON spine_events(source_kind, source_id, occurred_at, recorded_at)`
    );
    raw.exec(
      `CREATE INDEX IF NOT EXISTS idx_spine_events_source_run_summary
        ON spine_events(source_kind, source_id, run_id, occurred_at DESC)
        WHERE run_id IS NOT NULL`
    );

    return { droppedProviderId: hadProviderId };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "spine_events_source_columns", ...result });
  }
  return result;
}

// Terminal event types the connector-summary fold reads
// (connector-summary-read-model.ts's TERMINAL_RUN_EVENT_TYPES) — kept in
// exact sync so the backfill below only ever touches rows the fold itself
// would read, and the partial index it shares
// (idx_spine_events_terminal_seq) actually serves this UPDATE's WHERE
// clause instead of forcing a full-table scan.
const SPINE_TERMINAL_EVENT_TYPES_SQL = "('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')";

/**
 * Bounded, idempotent, set-based backfill of `spine_events.connector_instance_id`
 * for pre-existing TERMINAL rows whose identity already lives in
 * `data_json` (Sol fourth-verdict P1.1). A single `UPDATE ... WHERE
 * connector_instance_id IS NULL AND event_type IN (terminal types)` using
 * SQLite's `json_extract` — never a per-row SELECT+UPDATE app loop (the
 * exact anti-pattern `migrateSpineSourceColumns` above deliberately
 * abandoned for the non-critical `source_kind`/`source_id` columns).
 * Restricting to terminal event types bounds the scan to the same subset
 * `idx_spine_events_terminal_seq` already indexes — not the whole table —
 * and matching only `connector_instance_id IS NULL` rows makes the
 * `UPDATE` match zero rows (a cheap idempotent no-op) on every boot after
 * the first successful run, unlike the previously-rejected pattern that
 * genuinely never converged.
 *
 * Precedence matches `readEventConnectionId` in
 * connector-summary-read-model.ts exactly: `data.connector_instance_id`
 * first (when it is a non-empty JSON string), then `data.connection_id`.
 * A row with neither (a legitimately unattributable legacy event) is left
 * NULL — the fold's existing "refused" counter already treats that as
 * intentional, not an error.
 */
function migrateSpineEventsConnectorInstanceIdBackfill(
  scope: SystemScope,
  raw: SqliteDatabase,
  opts: MigrationOptions = {}
): { backfilledRows: number } {
  requireSystemScope(scope);
  if (!(tableColumns(raw, "spine_events").length && hasTableColumn(raw, "spine_events", "connector_instance_id"))) {
    return { backfilledRows: 0 };
  }
  const migration = raw.transaction(() => {
    const result = raw
      .prepare(
        `UPDATE spine_events
            SET connector_instance_id = COALESCE(
              NULLIF(json_extract(data_json, '$.connector_instance_id'), ''),
              NULLIF(json_extract(data_json, '$.connection_id'), '')
            )
          WHERE connector_instance_id IS NULL
            AND event_type IN ${SPINE_TERMINAL_EVENT_TYPES_SQL}
            AND (
              json_extract(data_json, '$.connector_instance_id') IS NOT NULL
              OR json_extract(data_json, '$.connection_id') IS NOT NULL
            )`
      )
      .run();
    return { backfilledRows: result.changes };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "spine_events_connector_instance_id_backfill", ...result });
  }
  return result;
}

/** Records the check value of each grant that has none (see `lib/grant-digest.ts`). */
export function fillSqliteGrantDigests(db: Pick<SqliteDatabase, "prepare">): void {
  const record = db.prepare("UPDATE grants SET grant_digest = ? WHERE grant_id = ?");
  for (const row of db.prepare(UNRECORDED_GRANTS_SQL).all<{ grant_id: string; grant_json: string }>()) {
    const digest = grantDigestOrNull(row.grant_json);
    if (digest !== null) record.run(digest, row.grant_id);
  }
}

/**
 * Permissions stored before `required_fields` existed get it once, from the source description the person approved.
 * A row that loses the member later is damaged, not old, so the COMPLETE receipt keeps this from hiding it.
 */
function migrateGrantRequiredFields(raw: SqliteDatabase): void {
  raw.transaction(() => {
    if (raw.prepare("SELECT 1 FROM storage_migration_ledger WHERE migration_id=? AND status='complete'")
      .get(GRANT_REQUIRED_FIELDS_MIGRATION_ID)) return;
    const evidence = raw.prepare(GRANT_REQUIRED_FIELDS_EVIDENCE_SQL);
    const issuance = raw.prepare(GRANT_REQUIRED_FIELDS_ISSUANCE_SQL);
    const updateGrant = raw.prepare("UPDATE grants SET grant_json=?, grant_digest=NULL WHERE grant_id=?");
    const attempts = raw.prepare("SELECT id, grant_id, grant_json, response_json FROM agent_connect_attempts WHERE grant_id IS NOT NULL");
    const updateAttempt = raw.prepare("UPDATE agent_connect_attempts SET grant_json=COALESCE(?,grant_json), response_json=COALESCE(?,response_json) WHERE id=?");
    type Attempt = { id: string; grant_id: string; grant_json: string | null; response_json: string | null };
    const copies = new Map<string, Attempt[]>();
    for (const row of attempts.all<Attempt>()) {
      const list = copies.get(row.grant_id) ?? [];
      list.push(row);
      copies.set(row.grant_id, list);
    }
    let changedRows = 0;
    for (const row of raw.prepare("SELECT grant_id, grant_json FROM grants").all<{ grant_id: string; grant_json: string }>()) {
      const empty = upgradeGrantRequiredFields(row.grant_json, () => undefined);
      if (empty === undefined) continue;
      const rows = evidence.all<GrantRequiredFieldsEvidence>(row.grant_id);
      const issueData = issuance.get<{ data_json: unknown }>(row.grant_id)?.data_json;
      const requiredFor = retainedFieldsFor(row.grant_json, rows, issueData);
      const upgraded = rows.length === 0 && issueData === undefined ? empty : upgradeGrantRequiredFields(row.grant_json, requiredFor);
      if (upgraded === undefined) continue;
      updateGrant.run(upgraded, row.grant_id);
      for (const copy of copies.get(row.grant_id) ?? []) {
        const grant = upgradeGrantReplayCopy(copy.grant_json, row.grant_id, requiredFor);
        const response = upgradeGrantReplayResponse(copy.response_json, row.grant_id, requiredFor);
        if (grant !== undefined || response !== undefined) updateAttempt.run(grant ?? null, response ?? null, copy.id);
      }
      changedRows += 1;
    }
    const now = new Date().toISOString();
    raw.prepare(`INSERT INTO storage_migration_ledger(migration_id,status,attempt_count,changed_rows,started_at,updated_at,completed_at)
      VALUES(?,'complete',1,?,?,?,?) ON CONFLICT(migration_id) DO UPDATE SET
        status='complete',attempt_count=attempt_count+1,changed_rows=excluded.changed_rows,
        updated_at=excluded.updated_at,completed_at=excluded.completed_at`)
      .run(GRANT_REQUIRED_FIELDS_MIGRATION_ID, changedRows, now, now, now);
  }).immediate();
}

/**
 * Set `run_history.scheduler_managed = 0` on the rows a device wrote. The
 * Postgres twin (`migratePostgresRunHistoryDeviceRunProvenance`) explains the
 * rule and why server rows are left alone.
 *
 * A database that predates the column carries `DEFAULT 1` (see
 * `migrateRunHistoryRename`), and SQLite cannot change a default in place. The
 * two run-history writers that leave the column unset
 * (`start-run-history.sql`, `insert-finalized-run-history.sql`) now set it to
 * 0 themselves, so the stale default no longer decides a value. This pass
 * repairs the rows already written. It is one statement in one transaction:
 * SQLite is the single-file local backend, where the Postgres ledger's bounded
 * pages answer a cost this table does not have. The COMPLETE receipt skips it
 * on later boots.
 */
const RETIRED_SOURCE_FIELD_MIGRATION_ID = "retired_collection_source_ids_v1";

function migrateRetiredCollectionSourceField(raw: SqliteDatabase): void {
  const done = raw
    .prepare("SELECT 1 FROM storage_migration_ledger WHERE migration_id=? AND status='complete'")
    .get(RETIRED_SOURCE_FIELD_MIGRATION_ID);
  if (done && !raw.prepare(`SELECT 1 FROM connectors WHERE manifest LIKE '%legacy_source_ids%'
      UNION ALL SELECT 1 FROM connector_activations WHERE canonical_manifest_json LIKE '%legacy_source_ids%' OR record_json LIKE '%legacy_source_ids%'
      UNION ALL SELECT 1 FROM connector_installs WHERE record_json LIKE '%legacy_source_ids%' LIMIT 1`).get()) return;
  if (!raw.prepare(`SELECT 1 FROM connectors UNION ALL SELECT 1 FROM connector_activations
      UNION ALL SELECT 1 FROM connector_installs LIMIT 1`).get()) return;
  raw.transaction(() => {
    const now = new Date().toISOString();
    let changedRows = 0;
    for (const row of raw.prepare("SELECT connector_id,manifest FROM connectors WHERE manifest LIKE '%legacy_source_ids%' ORDER BY connector_id")
      .all<{ connector_id: string; manifest: string }>()) {
      const rewritten = rewriteRetiredSourceFieldManifest(row.manifest);
      if (rewritten !== row.manifest) {
        raw.prepare("UPDATE connectors SET manifest=? WHERE connector_id=?").run(rewritten, row.connector_id);
        changedRows += 1;
      }
    }
    for (const row of raw.prepare("SELECT connector_id,record_json FROM connector_installs WHERE record_json LIKE '%legacy_source_ids%' ORDER BY connector_id")
      .all<{ connector_id: string; record_json: string }>()) {
      const record = JSON.parse(row.record_json) as Record<string, unknown>;
      if (record.manifest && typeof record.manifest === "object") {
        const before = JSON.stringify(record.manifest);
        const rewritten = rewriteRetiredSourceFieldManifest(before);
        if (rewritten !== before) {
          raw.prepare("UPDATE connector_installs SET record_json=? WHERE connector_id=?")
            .run(JSON.stringify({ ...record, manifest: JSON.parse(rewritten) }), row.connector_id);
          changedRows += 1;
        }
      }
    }
    for (const row of raw.prepare("SELECT connector_id,record_json,canonical_manifest_json,activation_id FROM connector_activations WHERE record_json LIKE '%legacy_source_ids%' OR canonical_manifest_json LIKE '%legacy_source_ids%' ORDER BY connector_id")
      .all<{ connector_id: string; record_json: string; canonical_manifest_json: string; activation_id: string }>()) {
      const next = rewriteRetiredSourceFieldActivation(row.record_json, row.canonical_manifest_json);
      if (!next.changed) continue;
      raw.prepare(`INSERT OR IGNORE INTO connector_activation_source_identity_evidence
        (connector_id,old_activation_id,canonical_manifest_json,preserved_at) VALUES(?,?,?,?)`)
        .run(row.connector_id, row.activation_id, next.oldCanonicalManifestJson, now);
      raw.prepare(`UPDATE connector_activations SET record_json=?,canonical_manifest_json=?,manifest_revision=?,activation_id=?
        WHERE connector_id=? AND activation_id=?`)
        .run(next.recordJson, next.canonicalManifestJson, next.manifestRevision, next.activationId, row.connector_id, row.activation_id);
      changedRows += 1;
    }
    if (done && changedRows === 0) return;
    raw.prepare(`INSERT INTO storage_migration_ledger(migration_id,status,attempt_count,changed_rows,started_at,updated_at,completed_at)
      VALUES(?,'complete',1,?,?,?,?) ON CONFLICT(migration_id) DO UPDATE SET status='complete',attempt_count=attempt_count+1,
      changed_rows=excluded.changed_rows,updated_at=excluded.updated_at,completed_at=excluded.completed_at`)
      .run(RETIRED_SOURCE_FIELD_MIGRATION_ID, changedRows, now, now, now);
  }).immediate();
}

function migrateRunHistoryDeviceRunProvenance(scope: SystemScope, raw: SqliteDatabase): void {
  requireSystemScope(scope);
  if (!(tableColumns(raw, "run_history").length && hasTableColumn(raw, "spine_events", "connector_instance_id"))) {
    return;
  }
  const receipt = raw
    .prepare("SELECT 1 FROM storage_migration_ledger WHERE migration_id = ? AND status = 'complete'")
    .get(RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID);
  if (receipt) {
    return;
  }
  // A database with no run history has nothing to repair, and every writer now
  // stamps the column explicitly. Writing a receipt here would put a boot-time
  // timestamp into every fresh schema, so a restored schema snapshot would no
  // longer equal a freshly initialized one. The first boot that finds rows
  // runs the repair and records the receipt.
  if (!raw.prepare("SELECT 1 FROM run_history LIMIT 1").get()) {
    return;
  }
  raw.transaction(() => {
    const result = raw
      .prepare(
        `UPDATE run_history
            SET scheduler_managed = 0
          WHERE scheduler_managed <> 0
            AND run_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM spine_events s
               WHERE s.run_id = run_history.run_id
                 AND s.actor_type = 'local_device'
                 AND COALESCE(
                   NULLIF(s.connector_instance_id, ''),
                   NULLIF(json_extract(s.data_json, '$.connector_instance_id'), ''),
                   NULLIF(json_extract(s.data_json, '$.connection_id'), '')
                 ) = run_history.connector_instance_id
            )`
      )
      .run();
    const nowIso = new Date().toISOString();
    raw
      .prepare(
        `INSERT INTO storage_migration_ledger(
           migration_id, status, attempt_count, changed_rows, started_at, updated_at, completed_at
         ) VALUES (?, 'complete', 1, ?, ?, ?, ?)
         ON CONFLICT(migration_id) DO UPDATE SET
           status = 'complete', changed_rows = excluded.changed_rows,
           attempt_count = attempt_count + 1, updated_at = excluded.updated_at, completed_at = excluded.completed_at`
      )
      .run(RUN_HISTORY_DEVICE_RUN_PROVENANCE_MIGRATION_ID, Number(result.changes), nowIso, nowIso, nowIso);
  })();
}

/**
 * Migrate `blob_bindings` to include `json_path` in the primary key.
 *
 * Pre-migration shape: PRIMARY KEY (blob_id, connector_id, stream, record_key).
 * Post-migration shape: PRIMARY KEY (blob_id, connector_id, stream, record_key, json_path)
 * with json_path TEXT NOT NULL and CHECK (json_path = '@record' OR substr(json_path, 1, 1) = '/').
 *
 * SQLite has no `ALTER TABLE ... ADD COLUMN ... PRIMARY KEY`, so the
 * migration is a full table rebuild: create blob_bindings_new with the
 * new shape, copy rows backfilling json_path = '@record' (the
 * pre-existing semantics — every legacy binding was a record-level
 * attachment-style binding), DROP the old table, and rename.
 *
 * Idempotent: detects the new shape via PRAGMA table_info and skips when
 * the column is already present.
 *
 * See docs/reference/binary-content-invariant-design-brief.md §4.6.
 */
function migrateBlobBindingsJsonPath(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  if (hasTableColumn(raw, "blob_bindings", "json_path")) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const migration = raw.transaction(() => {
    const before = raw.prepare("SELECT COUNT(*) AS count FROM blob_bindings").get<SqliteCountRow>()?.count ?? 0;

    raw.exec(`
      CREATE TABLE blob_bindings_new (
        blob_id       TEXT NOT NULL,
        connector_id  TEXT NOT NULL,
        stream        TEXT NOT NULL,
        record_key    TEXT NOT NULL,
        json_path     TEXT NOT NULL DEFAULT '@record',
        PRIMARY KEY(blob_id, connector_id, stream, record_key, json_path),
        FOREIGN KEY(blob_id) REFERENCES blobs(blob_id),
        CHECK (json_path = '@record' OR substr(json_path, 1, 1) = '/')
      );

      INSERT INTO blob_bindings_new (blob_id, connector_id, stream, record_key, json_path)
      SELECT blob_id, connector_id, stream, record_key, '@record'
      FROM blob_bindings;

      DROP TABLE blob_bindings;

      ALTER TABLE blob_bindings_new RENAME TO blob_bindings;

      CREATE INDEX IF NOT EXISTS idx_blob_bindings_record
        ON blob_bindings(connector_id, stream, record_key);
    `);

    const after = raw.prepare("SELECT COUNT(*) AS count FROM blob_bindings").get<SqliteCountRow>()?.count ?? 0;
    if (before !== after) {
      throw new Error(`blob_bindings json_path migration row-count mismatch: before=${before} after=${after}`);
    }
    return { backfilledRows: after, rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "blob_bindings_json_path", ...result });
  }
  return result;
}

function migrateSemanticSearchInstanceColumns(scope: SystemScope, raw: SqliteDatabase, opts: MigrationOptions = {}) {
  requireSystemScope(scope);
  const rowidHasInstance = hasTableColumn(raw, "semantic_search_rowid", "connector_instance_id");
  const blobHasInstance = hasTableColumn(raw, "semantic_search_blob", "connector_instance_id");
  const metaHasInstance = hasTableColumn(raw, "semantic_search_meta", "connector_instance_id");
  const progressHasInstance = hasTableColumn(raw, "semantic_search_backfill_progress", "connector_instance_id");
  if (rowidHasInstance && blobHasInstance && metaHasInstance && progressHasInstance) {
    return { backfilledRows: 0, rebuilt: false };
  }

  const migration = raw.transaction(() => {
    const rowids = raw
      .prepare(
        `SELECT ${rowidHasInstance ? "connector_instance_id," : ""} connector_id, scope_key, record_key, rowid, ${hasTableColumn(raw, "semantic_search_rowid", "input_identity") ? "input_identity" : "NULL AS input_identity"}
        FROM semantic_search_rowid`
      )
      .all<SemanticIndexRow>();
    const blobs = raw
      .prepare(
        `SELECT ${blobHasInstance ? "connector_instance_id," : ""} connector_id, scope_key, record_key, embedding, ${hasTableColumn(raw, "semantic_search_blob", "input_identity") ? "input_identity" : "NULL AS input_identity"}
        FROM semantic_search_blob`
      )
      .all<SemanticIndexRow>();
    const metas = raw
      .prepare(
        `SELECT ${metaHasInstance ? "connector_instance_id," : ""} connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at
        FROM semantic_search_meta`
      )
      .all<SemanticMetaRow>();
    const progressRows = raw
      .prepare(
        `SELECT ${progressHasInstance ? "connector_instance_id," : ""} connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at
        FROM semantic_search_backfill_progress`
      )
      .all<SemanticMetaRow>();

    const instanceIds = new Map<string, string>();
    const resolveInstanceId = (row: ConnectorScopedRow): string => {
      if (typeof row.connector_instance_id === "string" && row.connector_instance_id.trim()) {
        return row.connector_instance_id.trim();
      }
      if (!instanceIds.has(row.connector_id)) {
        instanceIds.set(row.connector_id, defaultConnectorInstanceIdForBackfill(scope, raw, row.connector_id));
      }
      return getMappedValue(instanceIds, row.connector_id);
    };

    raw.exec(`
      DROP TABLE IF EXISTS semantic_search_rowid;
      DROP TABLE IF EXISTS semantic_search_blob;
      DROP TABLE IF EXISTS semantic_search_meta;
      DROP TABLE IF EXISTS semantic_search_backfill_progress;

      CREATE TABLE semantic_search_meta (
        connector_instance_id TEXT NOT NULL,
        connector_id        TEXT NOT NULL,
        stream              TEXT NOT NULL,
        fields_fingerprint  TEXT NOT NULL,
        model_id            TEXT NOT NULL,
        dimensions          INTEGER NOT NULL,
        distance_metric     TEXT NOT NULL,
        updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY(connector_instance_id, stream)
      );

      CREATE TABLE semantic_search_backfill_progress (
        connector_instance_id TEXT NOT NULL,
        connector_id        TEXT NOT NULL,
        stream              TEXT NOT NULL,
        fields_fingerprint  TEXT NOT NULL,
        model_id            TEXT NOT NULL,
        dimensions          INTEGER NOT NULL,
        distance_metric     TEXT NOT NULL,
        updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY(connector_instance_id, stream)
      );

      CREATE TABLE semantic_search_rowid (
        connector_instance_id TEXT NOT NULL,
        connector_id  TEXT NOT NULL,
        scope_key     TEXT NOT NULL,
        record_key    TEXT NOT NULL,
        rowid         INTEGER NOT NULL,
        input_identity TEXT,
        PRIMARY KEY(connector_instance_id, scope_key, record_key)
      );

      CREATE TABLE semantic_search_blob (
        connector_instance_id TEXT NOT NULL,
        connector_id  TEXT NOT NULL,
        scope_key     TEXT NOT NULL,
        record_key    TEXT NOT NULL,
        embedding     BLOB NOT NULL,
        input_identity TEXT,
        PRIMARY KEY(connector_instance_id, scope_key, record_key)
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_search_blob_plan
        ON semantic_search_blob(connector_id, scope_key);
    `);

    const insertRowid = raw.prepare(
      `INSERT INTO semantic_search_rowid(connector_instance_id, connector_id, scope_key, record_key, rowid, input_identity)
        VALUES(?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowids) {
      insertRowid.run(
        resolveInstanceId(row),
        row.connector_id,
        row.scope_key,
        row.record_key,
        row.rowid,
        row.input_identity ?? null
      );
    }

    const insertBlob = raw.prepare(
      `INSERT INTO semantic_search_blob(connector_instance_id, connector_id, scope_key, record_key, embedding, input_identity)
        VALUES(?, ?, ?, ?, ?, ?)`
    );
    for (const row of blobs) {
      insertBlob.run(
        resolveInstanceId(row),
        row.connector_id,
        row.scope_key,
        row.record_key,
        row.embedding,
        row.input_identity ?? null
      );
    }

    const insertMeta = raw.prepare(
      `INSERT INTO semantic_search_meta(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of metas) {
      insertMeta.run(
        resolveInstanceId(row),
        row.connector_id,
        row.stream,
        row.fields_fingerprint,
        row.model_id,
        row.dimensions,
        row.distance_metric,
        row.updated_at
      );
    }

    const insertProgress = raw.prepare(
      `INSERT INTO semantic_search_backfill_progress(connector_instance_id, connector_id, stream, fields_fingerprint, model_id, dimensions, distance_metric, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of progressRows) {
      insertProgress.run(
        resolveInstanceId(row),
        row.connector_id,
        row.stream,
        row.fields_fingerprint,
        row.model_id,
        row.dimensions,
        row.distance_metric,
        row.updated_at
      );
    }

    return { backfilledRows: rowids.length + blobs.length + metas.length + progressRows.length, rebuilt: true };
  });

  const result = migration();
  if (typeof opts.onSchemaMigration === "function") {
    opts.onSchemaMigration({ name: "semantic_search_instance_columns", ...result });
  }
  return result;
}

function loadVectorExtension(raw: SqliteDatabase): VectorIndexKind {
  try {
    loadSqliteVec(raw);
    // Confirm the extension is actually usable — load() can succeed but
    // vec_version() can still fail if the binary mismatches. Fail-closed:
    // any error here degrades to blob-flat rather than advertising
    // sqlite-vec and then crashing on first MATCH.
    raw.prepare("SELECT vec_version() AS v").get();
    return "sqlite-vec";
  } catch {
    return "blob-flat";
  }
}

const SEMANTIC_VEC_LOCAL_DEVICE_IDS = "semantic_vec_local_device_ids_v1";

/**
 * `migrateLocalDeviceConnectorInstances` gave the entries of an old `local-device:...` connector their current id in
 * `semantic_search_rowid` but not in the vector table, and a search by meaning filters on the id in both. Copy the id
 * over, once per database. It reads the vector table whole, and vec0 takes such a change only at an exact rowid.
 */
function renameLocalDeviceVectors(scope: SystemScope, raw: SqliteDatabase, opts: InitDbOptions): void {
  requireSystemScope(scope);
  if (!hasTableColumn(raw, "semantic_search_vec", "connector_instance_id")) return;
  if (raw.prepare("SELECT 1 FROM storage_migration_ledger WHERE migration_id = ?").get(SEMANTIC_VEC_LOCAL_DEVICE_IDS)) return;
  opts.preparing?.start();
  raw.transaction(() => {
    const stale = raw.prepare(`SELECT CAST(v.rowid AS TEXT) AS rowid, s.connector_id FROM semantic_search_vec v
      JOIN semantic_search_rowid s ON s.rowid = v.rowid AND s.connector_instance_id = v.connector_instance_id
        AND s.scope_key = v.scope_key AND s.record_key = v.record_key
      WHERE substr(v.connector_id, 1, 13) = 'local-device:' AND s.connector_id <> v.connector_id`)
      .all<{ connector_id: string; rowid: string }>();
    const rename = raw.prepare("UPDATE semantic_search_vec SET connector_id = ? WHERE rowid = ?");
    for (const { connector_id, rowid } of stale) rename.run(connector_id, BigInt(rowid));
    raw.prepare(`INSERT INTO storage_migration_ledger(migration_id,status,updated_at) VALUES (?, 'complete', ?)
      ON CONFLICT(migration_id) DO NOTHING`).run(SEMANTIC_VEC_LOCAL_DEVICE_IDS, new Date().toISOString());
  }).immediate();
}

// A fallback open may erase record sidecars, and change or erase records, without being able to touch their vec0
// rows. Use the existing SQLite migration ledger as a one-shot debt note. Its cursor holds each stream's newest version
// at the first fallback open, as [connection, stream, version]: a record above it changed while vec0 was away.
const SEMANTIC_VEC_FALLBACK_NOTE = "semantic_vec_fallback_cleanup_v1";

/**
 * Search answers from vec0 before the background check has run, so a vector made from an older text must not come back.
 * Drop the sidecar row of each entry that the fallback made from another text, and of each record that changed during
 * the fallback but was not indexed yet. A vector without its sidecar row is then removed with the other orphans.
 */
function dropSidecarsOfChangedRecords(scope: SystemScope, raw: SqliteDatabase, versionsAtFallback: string | null): void {
  requireSystemScope(scope);
  raw.exec(`DELETE FROM semantic_search_rowid WHERE EXISTS (SELECT 1 FROM semantic_search_blob b
    WHERE b.connector_instance_id = semantic_search_rowid.connector_instance_id
      AND b.scope_key = semantic_search_rowid.scope_key AND b.record_key = semantic_search_rowid.record_key
      AND b.input_identity IS NOT semantic_search_rowid.input_identity)`);
  const before = new Map((JSON.parse(versionsAtFallback ?? "[]") as [string, string, number][])
    .map(([instance, stream, version]) => [JSON.stringify([instance, stream]), version]));
  const drop = raw.prepare(`DELETE FROM semantic_search_rowid
    WHERE connector_instance_id = ? AND scope_key >= ? AND scope_key < ? AND record_key IN (
      SELECT record_key FROM records WHERE connector_instance_id = ? AND stream = ? AND version > ?)`);
  const streams = raw.prepare("SELECT connector_instance_id AS instance, stream, max_version AS version FROM version_counter")
    .all<{ instance: string; stream: string; version: number }>();
  for (const { instance, stream, version } of streams) {
    const known = before.get(JSON.stringify([instance, stream])) ?? 0;
    // A scope key is JSON [stream, field]: all keys of the stream start with this text, and "-" follows ",".
    const start = `[${JSON.stringify(stream)}`;
    if (version > known) drop.run(instance, `${start},`, `${start}-`, instance, stream, known);
  }
}

function reconcileSemanticVecFallback(scope: SystemScope, raw: SqliteDatabase, kind: VectorIndexKind, opts: InitDbOptions): void {
  requireSystemScope(scope);
  const hasVecTable = () => raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='semantic_search_vec'").get();
  if (kind === "blob-flat") {
    if (hasVecTable()) {
      raw.prepare(`INSERT INTO storage_migration_ledger(migration_id,status,cursor,updated_at)
        VALUES (?, 'pending', (SELECT json_group_array(json_array(connector_instance_id, stream, max_version))
          FROM version_counter), ?) ON CONFLICT(migration_id) DO NOTHING`)
        .run(SEMANTIC_VEC_FALLBACK_NOTE, new Date().toISOString());
    }
    return;
  }
  const owed = raw.prepare("SELECT cursor FROM storage_migration_ledger WHERE migration_id = ?");
  if (!owed.get(SEMANTIC_VEC_FALLBACK_NOTE)) return;
  opts.preparing?.start();
  raw.transaction(() => {
    // A healthy boot never runs this full comparison. On returning from fallback, compare
    // exact metadata, not counts, and clear the note only with the deletions.
    const note = owed.get<{ cursor: string | null }>(SEMANTIC_VEC_FALLBACK_NOTE);
    if (!note) return;
    // A table from before connections had their own rows cannot be compared, and must not stop the start.
    if (hasTableColumn(raw, "semantic_search_vec", "connector_instance_id")) {
      dropSidecarsOfChangedRecords(scope, raw, note.cursor);
      const orphans = raw.prepare(`SELECT CAST(v.rowid AS TEXT) AS rowid FROM semantic_search_vec v
        WHERE NOT EXISTS (SELECT 1 FROM semantic_search_rowid s
          WHERE s.rowid = v.rowid AND s.connector_instance_id = v.connector_instance_id
            AND s.scope_key = v.scope_key AND s.record_key = v.record_key
            AND s.connector_id = v.connector_id)`).all<{ rowid: string }>();
      const remove = raw.prepare("DELETE FROM semantic_search_vec WHERE rowid = ?");
      // SQLite rowids can exceed JavaScript's exact integer range.
      for (const { rowid } of orphans) remove.run(BigInt(rowid));
    }
    // The fallback entries grow old from here on, and a later fallback would answer from them. No position holds for
    // either store now: the next check reads all records, and makes only the entries that are missing.
    raw.exec("DELETE FROM semantic_search_blob");
    raw.exec("UPDATE semantic_search_meta SET indexed_through_version = NULL");
    raw.exec("UPDATE semantic_search_backfill_progress SET indexed_through_version = NULL");
    raw.prepare("DELETE FROM storage_migration_ledger WHERE migration_id = ?").run(SEMANTIC_VEC_FALLBACK_NOTE);
  }).immediate();
}

/**
 * Publish `bytes` as a new database file at `path`, or throw if `path` cannot be
 * published: EEXIST when anything already exists there, or another error from
 * `link` when the filesystem has no hard links. The bytes are written in full to
 * a unique temporary file in the same directory first, so no other process can
 * open a partly written database. The hard link then makes the file visible at
 * `path` in one step, and it never replaces a competing database. The temporary
 * file is removed either way.
 */
export function publishSchemaSnapshotFile(
  path: string,
  bytes: Buffer,
  link: (existingPath: string, newPath: string) => void = linkSync,
): void {
  const temporaryPath = `${path}.snapshot-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(temporaryPath, bytes, { flag: "wx" });
    link(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

/**
 * Create the schema on `raw`, a connection to a database with no schema yet.
 * It does not read or write the module's database handle or store-cache
 * identity, so `initDb` can run it on a private `:memory:` connection (see
 * `buildPrivateSchemaSnapshot`) as well as on the connection it returns.
 * `vectors` says what search by meaning uses here; it is left out for a database that is only a template.
 */
function buildSqliteSchema(raw: SqliteDatabase, opts: InitDbOptions, vectors?: VectorIndexKind): void {
  const scope = systemScope("SQLite schema setup and migrations");
  // SQLite's documented table-rebuild procedure disables FK enforcement before
  // BEGIN, checks references before COMMIT, then restores enforcement outside
  // the transaction: https://www.sqlite.org/lang_altertable.html#otheralter
  raw.pragma("foreign_keys = OFF");
  try {
    // Hold the writer lock across every schema probe and DDL replacement.
    // With the default 30s busy timeout and five attempts, contenders can wait
    // about 151.5s; busyTimeoutMs can raise that bound for larger migrations.
    runWithSqliteBusyRetrySync(
      () => raw.transaction(() => {
        buildSqliteSchemaInTransaction(scope, raw, opts);
        const violations = raw.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) {
          throw new Error(`SQLite bootstrap failed foreign_key_check: ${JSON.stringify(violations)}`);
        }
      }).immediate(),
      { onRetry: opts.onSchemaRetry }
    );
  } finally {
    raw.pragma("foreign_keys = ON");
  }
  if (vectors) {
    if (vectors === "sqlite-vec") renameLocalDeviceVectors(scope, raw, opts);
    reconcileSemanticVecFallback(scope, raw, vectors, opts);
  }
}

/** Detect an outstanding index build on an existing, nonempty table with constant-work probes.
 * The index/table names come only from static schema text, never stored or user data. */
function notePendingIndexBuild(raw: SqliteDatabase, opts: InitDbOptions, index: string, table: string, replace = false): void {
  if (!opts.preparing) return;
  const present = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(index);
  if (present && !replace) return;
  if (!raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)) return;
  if (raw.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) opts.preparing.start();
}

function buildSqliteSchemaInTransaction(scope: SystemScope, raw: SqliteDatabase, opts: InitDbOptions): void {
  requireSystemScope(scope);
  // The caller holds BEGIN IMMEDIATE across schema probes and DDL. The busy
  // retry in buildSqliteSchema wraps this whole body, not only the lock
  // acquisition: a transient failure anywhere inside it (body, onSchemaMigration
  // callbacks, commit) rolls the unit back and runs it again, so a callback can
  // run more than once for one successful bootstrap.
  if (opts.preparing) {
    for (const match of SCHEMA.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)\s+ON (\w+)/g)) {
      notePendingIndexBuild(raw, opts, match[1]!, match[2]!);
    }
  }
  raw.exec(SCHEMA);
  addColumnIfMissing(raw, "connectors", "definition_incarnation", "TEXT");
  // A fresh definition must not reuse the marker of an identical deleted row.
  // The schema transaction holds the writer lock while legacy rows get a marker.
  raw.exec(`
    UPDATE connectors SET definition_incarnation=lower(hex(randomblob(16))) WHERE definition_incarnation IS NULL;
    CREATE TRIGGER IF NOT EXISTS connector_definition_incarnation_insert
    AFTER INSERT ON connectors WHEN NEW.definition_incarnation IS NULL
    BEGIN
      UPDATE connectors SET definition_incarnation=lower(hex(randomblob(16))) WHERE connector_id=NEW.connector_id;
    END;
  `);
  addColumnIfMissing(raw, "web_push_subscriptions", "owner_session_hash", "TEXT");
  addColumnIfMissing(raw, "web_push_subscriptions", "registration_revision", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(raw, "web_push_subscriptions", "web_origin", "TEXT");
  // Replace the old endpoint-only uniqueness without losing delivery history.
  // The enclosing immediate transaction makes the rebuild atomic on restart.
  const pushIndexes = raw.prepare("PRAGMA index_list(web_push_subscriptions)").all<{ name: string; unique: number }>();
  const hasEndpointOnly = pushIndexes.some((index) => {
    if (!index.unique) return false;
    const columns = raw.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all<{ name: string }>(index.name);
    return columns.length === 1 && columns[0]?.name === "endpoint";
  });
  if (hasEndpointOnly) {
    raw.exec(`
      CREATE TABLE web_push_subscriptions_new (
        id TEXT PRIMARY KEY, owner_subject_id TEXT NOT NULL, endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        revoked_at TEXT, last_success_at TEXT, last_failure_at TEXT, last_failure_reason TEXT,
        last_used_at TEXT, user_agent TEXT, platform TEXT, device_label TEXT,
        owner_session_hash TEXT,
        registration_revision TEXT NOT NULL DEFAULT '',
        web_origin TEXT
      );
      INSERT INTO web_push_subscriptions_new (
        id, owner_subject_id, endpoint, p256dh, auth, created_at, updated_at,
        revoked_at, last_success_at, last_failure_at, last_failure_reason,
        last_used_at, user_agent, platform, device_label,
        owner_session_hash, registration_revision, web_origin
      )
      SELECT id, owner_subject_id, endpoint, p256dh, auth, created_at, updated_at,
        revoked_at, last_success_at, last_failure_at, last_failure_reason,
        last_used_at, user_agent, platform, device_label,
        owner_session_hash, registration_revision, web_origin
      FROM web_push_subscriptions;
      DROP TABLE web_push_subscriptions;
      ALTER TABLE web_push_subscriptions_new RENAME TO web_push_subscriptions;
      CREATE INDEX idx_web_push_subscriptions_owner_active ON web_push_subscriptions(owner_subject_id, revoked_at, updated_at);
    `);
  }
  raw.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_web_push_subscriptions_owner_endpoint ON web_push_subscriptions(owner_subject_id, endpoint)");
  for (const table of ["lexical_search_snapshots", "semantic_search_snapshots"]) {
    const columns = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === "query")) {
      raw.exec(`DELETE FROM ${table}; ALTER TABLE ${table} RENAME COLUMN query TO query_digest`);
    }
  }
  // The red-stage table may already contain random handles. Add metadata in
  // place so those exact issued mappings remain readable as legacy rows.
  addColumnIfMissing(raw, "pairwise_identity_handles", "client_sector", "TEXT");
  addColumnIfMissing(raw, "pairwise_identity_handles", "scheme", "TEXT NOT NULL DEFAULT 'legacy' CHECK (scheme IN ('legacy','v1'))");
  // A legacy row and its v1 successor share the original six-column tuple, so
  // the key must include scheme. SQLite cannot change a primary key in place:
  // rebuild once, atomically, copying every disclosed handle unchanged. The
  // shape is re-read inside the write lock so a concurrent starter skips it.
  raw
    .transaction(() => {
      const key = raw
        .prepare("SELECT name FROM pragma_table_info('pairwise_identity_handles') WHERE pk > 0 ORDER BY pk")
        .all<{ name: string }>()
        .map((column) => column.name)
        .join(",");
      if (key === "issuer,subject_id,client_id,kind,source_id,internal_id,scheme") return;
      if (key !== "issuer,subject_id,client_id,kind,source_id,internal_id") {
        throw new Error("Unsupported pairwise_identity_handles primary key; refusing an unsafe migration.");
      }
      raw.exec(`
        CREATE TABLE pairwise_identity_handles_new (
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
        INSERT INTO pairwise_identity_handles_new
          (issuer,subject_id,client_id,kind,source_id,internal_id,client_sector,scheme,handle)
        SELECT issuer,subject_id,client_id,kind,source_id,internal_id,client_sector,scheme,handle
          FROM pairwise_identity_handles;
        DROP TABLE pairwise_identity_handles;
        ALTER TABLE pairwise_identity_handles_new RENAME TO pairwise_identity_handles;
        CREATE UNIQUE INDEX idx_pairwise_identity_handles_v1_scope
          ON pairwise_identity_handles(issuer, client_sector, kind, subject_id, internal_id)
          WHERE scheme = 'v1';
      `);
    })
    .immediate();
  raw.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pairwise_identity_handles_v1_scope
       ON pairwise_identity_handles(issuer, client_sector, kind, subject_id, internal_id)
       WHERE scheme = 'v1'`
  );
  // Older registries contain only the uniqueness key. Keep those claims
  // spent, but leave them without a replay payload so the store fails closed
  // instead of fabricating terminal evidence from an incomplete row.
  addColumnIfMissing(raw, "stream_evidence_run_registry", "payload_json", "TEXT");
  addColumnIfMissing(raw, "stream_evidence_run_registry", "replay_identity_json", "TEXT");
  addColumnIfMissing(raw, "stream_evidence_run_registry", "payload_digest", "TEXT");
  addColumnIfMissing(raw, "stream_evidence_run_registry", "event_id", "TEXT");
  // Idempotent column additions for tables that pre-existed before the
  // column was introduced. SQLite has no `ADD COLUMN IF NOT EXISTS`, so
  // we probe pragma table_info and only ALTER when the column is missing.
  // Adds the non-redeemable `approval_id` column on the consent + device
  // auth tables; see SCHEMA comment for rationale.
  addColumnIfMissing(raw, "pending_consents", "approval_id", "TEXT");
  addColumnIfMissing(raw, "pending_consents", "approval_review_revision", "TEXT");
  addColumnIfMissing(raw, "pending_consents", "approval_review_digest", "TEXT");
  addColumnIfMissing(raw, "pending_consents", "approval_review_json", "TEXT");
  addColumnIfMissing(raw, "pending_consents", "interval_seconds", "INTEGER NOT NULL DEFAULT 2");
  addColumnIfMissing(raw, "pending_consents", "last_polled_at", "TEXT");
  addColumnIfMissing(raw, "owner_device_auth", "approval_id", "TEXT");
  addColumnIfMissing(raw, "owner_device_auth", "wrong_attempts", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "consent_exchange_codes", "proof_hash", "TEXT");
  // Add the v0.1 refresh-family columns without reconstructing legacy token
  // state. The fail-closed migration below revokes families and bound bearers
  // that lack the new linkage, so they require fresh authorization.
  addColumnIfMissing(raw, "oauth_refresh_tokens", "family_id", "TEXT");
  addColumnIfMissing(raw, "oauth_refresh_tokens", "generation", "INTEGER");
  addColumnIfMissing(raw, "oauth_refresh_tokens", "parent_generation", "INTEGER");
  addColumnIfMissing(raw, "oauth_refresh_tokens", "superseded_at", "TEXT");
  addColumnIfMissing(raw, "tokens", "refresh_family_id", "TEXT");
  // Preserve unbound Console bearers for local-open mode; authenticated
  // introspection rejects this credential family without a session.
  addColumnIfMissing(raw, "tokens", "owner_session_id_hash", "TEXT");
  addColumnIfMissing(raw, "tokens", "internal_owner_bearer", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "grants", "grant_digest", "TEXT");
  raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tokens_live_owner_session
    ON tokens(owner_session_id_hash) WHERE owner_session_id_hash IS NOT NULL AND revoked = 0`);
  raw.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_family_generation ON oauth_refresh_tokens(family_id, generation)"
  );
  raw.exec("CREATE INDEX IF NOT EXISTS idx_tokens_refresh_family ON tokens(refresh_family_id, revoked)");
  // Absent-only grant expiry: grants issued before that normalization
  // persisted an explicit `"expires_at": null` in grant_json. `null` and
  // absent both mean "no expiry", so dropping the member is a representation
  // change, not an authorization change. Scoped to the JSON-null case so a
  // string expiry is never touched, and idempotent so repeated boots are
  // no-ops.
  //
  // `json_valid(grant_json)` is load-bearing, not defensive decoration. This
  // column is TEXT with no database-level JSON constraint, so it can hold a
  // malformed blob, and SQLite's `json_type()` raises `malformed JSON` rather
  // than returning NULL when it reads one. Without the guard a single corrupt
  // historical row — possibly for a long-revoked grant — would abort this
  // migration and take the whole server down at boot. Availability wins here:
  // a malformed grant is skipped and reported, never repaired or deleted, and
  // it stays unusable because the parser that reads it still fails closed.
  // The PostgreSQL column is JSONB, which cannot hold malformed JSON, so the
  // equivalent migration there carries no such risk and needs no guard.
  const malformedGrantIds = (raw
    .prepare("SELECT grant_id FROM grants WHERE json_valid(grant_json) = 0 ORDER BY grant_id")
    .all() as { grant_id: string }[]).map((row) => row.grant_id);
  if (malformedGrantIds.length > 0) {
    console.warn(
      `[db] absent-only grant expiry migration skipped ${malformedGrantIds.length} grant row(s) whose grant_json is not valid JSON; these grants remain unusable and were left untouched: ${malformedGrantIds.join(", ")}`
    );
  }
  raw.exec(`
    UPDATE grants
       SET grant_json = json_remove(grant_json, '$.expires_at'), grant_digest = NULL
     WHERE json_valid(grant_json)
       AND json_type(grant_json, '$.expires_at') = 'null';
  `);
  raw.transaction(() =>
    raw.exec(`
    UPDATE tokens
       SET revoked = 1
     WHERE revoked = 0
       AND (
         grant_id IN (
           SELECT legacy.grant_id
             FROM oauth_refresh_tokens legacy
            WHERE legacy.grant_id IS NOT NULL
              AND legacy.status <> 'revoked'
              AND NOT EXISTS (
                SELECT 1 FROM tokens linked WHERE linked.refresh_family_id = legacy.family_id
              )
         )
         OR package_id IN (
           SELECT legacy.package_id
             FROM oauth_refresh_tokens legacy
            WHERE legacy.package_id IS NOT NULL
              AND legacy.status <> 'revoked'
              AND NOT EXISTS (
                SELECT 1 FROM tokens linked WHERE linked.refresh_family_id = legacy.family_id
              )
         )
       );
    UPDATE oauth_refresh_tokens
       SET status = 'revoked',
           revoked_at = COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     WHERE status <> 'revoked'
       AND NOT EXISTS (
         SELECT 1 FROM tokens linked WHERE linked.refresh_family_id = oauth_refresh_tokens.family_id
       );
    `)
  )();
  addColumnIfMissing(raw, "device_exporters", "agent_version", "TEXT");
  addColumnIfMissing(raw, "device_exporters", "collector_protocol_version", "TEXT");
  addColumnIfMissing(raw, "device_exporters", "last_heartbeat_at", "TEXT");
  addColumnIfMissing(raw, "device_exporters", "last_error_json", "TEXT");
  addColumnIfMissing(raw, "device_enrollment_codes", "connector_id", "TEXT NOT NULL DEFAULT 'unknown'");
  addColumnIfMissing(raw, "device_enrollment_codes", "local_binding_id", "TEXT NOT NULL DEFAULT 'default'");
  addColumnIfMissing(raw, "device_enrollment_codes", "display_name", "TEXT");
  addColumnIfMissing(raw, "device_enrollment_codes", "collection_scope_json", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "connector_instance_id", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "source_kind", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "last_error_json", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "last_heartbeat_at", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "last_heartbeat_status", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "records_pending", "INTEGER");
  addColumnIfMissing(raw, "device_source_instances", "outbox_diagnostics_json", "TEXT");
  addColumnIfMissing(raw, "device_source_instances", "manifest_generation", "INTEGER");
  addColumnIfMissing(raw, "connector_instances", "manifest_generation", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "connector_state", "manifest_generation", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "grant_connector_state", "manifest_generation", "INTEGER NOT NULL DEFAULT 0");
  migrateDeviceIngestBatchOutcomes(raw);
  addColumnIfMissing(raw, "connector_schedules", "generation", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(raw, "connector_schedules", "owner_assisted", "INTEGER NOT NULL DEFAULT 0");
  if (addColumnIfMissing(raw, "browser_surface_leases", "schedule_generation", "TEXT")) {
    raw
      .prepare(`UPDATE browser_surface_leases SET schedule_generation = ? WHERE status IN (${QUEUED_LEASE_STATUSES_SQL})`)
      .run(PRE_UPGRADE_SCHEDULE_GENERATION);
  }
  addColumnIfMissing(raw, "browser_surfaces", "surface_mode", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "surface_subject_id", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "surface_source", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "stream_origin", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "window_settle_endpoint", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "container_name", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "profile_dir", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "profile_volume", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "browser_generation_hash", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "allocator_metadata_json", "TEXT");
  addColumnIfMissing(raw, "browser_surfaces", "retained", "INTEGER CHECK (retained IS NULL OR retained IN (0, 1))");
  migrateBrowserSurfaceLeaseEnumChecks(scope, raw);
  ensureBrowserSurfaceLeaseIndexes(raw);
  ensureConnectorSummaryEvidenceColumns(raw);
  // Adaptive whale-repair pages: pre-existing databases have the durable
  // chunk table but not the next page limit. Add it without rewriting the
  // retained records or changing any evidence authority.
  addColumnIfMissing(raw, "connector_summary_evidence_repair_chunk", "page_size", "INTEGER");
  ensureRetainedSizeRejectionColumns(scope, raw);
  ensureRetainedSizeStoredFigureColumns(raw);
  addColumnIfMissing(raw, "people", "paused_at", "INTEGER");
  addColumnIfMissing(raw, "people", "purged_at", "INTEGER");
  addColumnIfMissing(raw, "people", "sign_in_help_on", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "people", "sign_in_help_revision", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "people", "sign_in_help_notice_link_id", "TEXT");
  addColumnIfMissing(raw, "people_install_state", "instance_identity_fingerprint", "TEXT");
  addColumnIfMissing(raw, "people_invites", "idempotency_key_hash", "TEXT");
  // Cancelled or used: kept until it expires, so its attempt key cannot make a new invitation.
  addColumnIfMissing(raw, "people_invites", "closed_at", "INTEGER");
  raw.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_people_invites_idempotency_hash ON people_invites(inviter_id, idempotency_key_hash) WHERE idempotency_key_hash IS NOT NULL"
  );
  addColumnIfMissing(raw, "people", "sign_in_help_device_hash", "TEXT");
  addColumnIfMissing(raw, "people", "sign_in_help_origin", "TEXT");
  addColumnIfMissing(raw, "people", "known_browser_revision", "INTEGER NOT NULL DEFAULT 0");
  // Existing names: the install owner's placeholder is the default (the person the install was adopted with, or
  // before adoption its earliest person, while still called "Admin"). A person with no password of their own who
  // signs in through a service was made by an invitation, whose name an admin typed ('invite'). Everyone else is
  // 'typed': the invitation record is gone, so a person who joined with a password and kept the invited name
  // cannot be told from one who typed it, and keeping it is the safe side.
  if (addColumnIfMissing(raw, "people", "name_source", "TEXT NOT NULL DEFAULT 'default' CHECK (name_source IN ('default', 'invite', 'typed', 'provider'))")) {
    raw.exec(`UPDATE people SET name_source = CASE
      WHEN name = 'Admin' AND subject_id = COALESCE(
        (SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1),
        (SELECT subject_id FROM people ORDER BY created_at, person_id LIMIT 1)
      ) THEN 'default'
      WHEN verifier_json IS NULL AND EXISTS (SELECT 1 FROM people_oidc_identities i WHERE i.person_id = people.person_id)
        AND subject_id <> COALESCE(
          (SELECT adopted_subject_id FROM people_install_state WHERE singleton = 1),
          (SELECT subject_id FROM people ORDER BY created_at, person_id LIMIT 1)
        ) THEN 'invite'
      ELSE 'typed' END`);
  }
  addColumnIfMissing(raw, "people_oidc_config", "tested_name", "TEXT");
  addColumnIfMissing(raw, "people_oidc_config", "tested_contact", "TEXT");
  addColumnIfMissing(raw, "people_oidc_config", "tested_groups_json", "TEXT");
  addColumnIfMissing(raw, "people_oidc_identities", "contact", "TEXT");
  addColumnIfMissing(raw, "people_oidc_identities", "picture_url", "TEXT");
  addColumnIfMissing(raw, "people_oidc_identities", "picture_content_type", "TEXT");
  addColumnIfMissing(raw, "people_oidc_identities", "picture_base64", "TEXT");
  addColumnIfMissing(raw, "people_oidc_identities", "name", "TEXT");
  ensureConnectorMaintenanceCursorColumns(raw);
  migrateManifestWriteViolations(scope, raw);
  // Starvation-avoidance backoff columns for search_index_dirty (see the
  // CREATE TABLE comment above): a pre-existing reference DB created the
  // table before these columns existed on it.
  addColumnIfMissing(raw, "search_index_dirty", "attempts", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(raw, "search_index_dirty", "next_attempt_at", "TEXT");
  // Monotonic per-scope CAS generation (see the CREATE TABLE comment above):
  // a pre-existing reference DB created the table before this column
  // existed. Pre-existing rows seed with 0; any subsequent mark-dirty write
  // bumps it, so a reconcile that read revision=0 before this migration ran
  // still correctly fails its clear CAS if a mark landed in between. It must
  // exist before the park-flag step below, which updates it.
  addColumnIfMissing(raw, "search_index_dirty", "revision", "INTEGER NOT NULL DEFAULT 0");
  // Marks after the newest one that asked for a full check (see the PostgreSQL schema).
  addColumnIfMissing(raw, "search_index_dirty", "marks_since_full_check", "INTEGER NOT NULL DEFAULT 0");
  // The revision at which the words were last proven right (see DirtySearchIndexScope).
  addColumnIfMissing(raw, "search_index_dirty", "words_checked_revision", "INTEGER");
  raw.transaction(() => {
    if (addColumnIfMissing(raw, "search_index_dirty", "needs_full_check", "INTEGER NOT NULL DEFAULT 0")) {
      raw.exec("UPDATE search_index_dirty SET needs_full_check = 1 WHERE dirty <> 0");
    }
  })();
  // Before this flag existed nothing could park a scope on purpose, so every
  // delayed row from before it is an automatic failure backoff. A first boot
  // leaves such rows NULL and the reclassification below turns them into
  // ordinary retry state, the same as a database that already ran an older
  // migration that left them NULL.
  raw.transaction(() => {
    if (addColumnIfMissing(raw, "search_index_dirty", "operator_parked", "INTEGER DEFAULT 0")) {
      raw.exec(`UPDATE search_index_dirty
                SET operator_parked = CASE WHEN next_attempt_at IS NULL THEN 0 ELSE NULL END`);
    }
    // Every eligibility query reads `operator_parked = 0`, so a NULL row is
    // never retried. Idempotent: no row is NULL after the first boot, and no
    // writer produces NULL (inserts set the flag or take the default).
    // `revision + 1` makes any in-flight attempt on the old state lose its
    // clear, the same effect as a rearm.
    raw.exec(`UPDATE search_index_dirty
              SET operator_parked = 0, attempts = 0, next_attempt_at = NULL, revision = revision + 1
              WHERE operator_parked IS NULL`);
    // SQLite cannot add NOT NULL to an existing column without rebuilding the
    // table, so triggers make the flag as strict as the PostgreSQL column:
    // a NULL written between boots is refused instead of stranding the scope.
    raw.exec(`CREATE TRIGGER IF NOT EXISTS search_index_dirty_operator_parked_not_null_insert
              BEFORE INSERT ON search_index_dirty WHEN NEW.operator_parked IS NULL
              BEGIN SELECT RAISE(ABORT, 'search_index_dirty.operator_parked must not be NULL'); END`);
    raw.exec(`CREATE TRIGGER IF NOT EXISTS search_index_dirty_operator_parked_not_null_update
              BEFORE UPDATE OF operator_parked ON search_index_dirty WHEN NEW.operator_parked IS NULL
              BEGIN SELECT RAISE(ABORT, 'search_index_dirty.operator_parked must not be NULL'); END`);
  }).immediate();
  ensureRecordResetGenerationColumn(raw);
  ensureRecordIdentityGenerationColumns(raw);
  // Incremental add-source linkage: a later same-client ceremony records the
  // prior package it extends via `parent_package_id`. Pre-existing reference
  // DBs predate the column; add it non-destructively (NULL = a root package
  // with no prior linkage). It is cumulative-view/audit metadata only and
  // carries no source or stream authority — record access is still governed
  // solely by active child grants.
  addColumnIfMissing(raw, "grant_packages", "parent_package_id", "TEXT");
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_grant_packages_parent
       ON grant_packages(parent_package_id)`
  );
  // Disclosure-spine `event_seq` migration. Pre-existing reference DBs were
  // created before `event_seq` existed; add the column non-destructively and
  // seed any rows that lack a value. An interrupted boot can leave the column
  // present while a concurrent writer has already assigned sequences, so
  // preserve those values and allocate NULL rows above the current maximum,
  // ordered by `rowid`. After backfill, `event_seq` is the only ordering
  // surface readers and cursors consult; the cursor contract no longer reads
  // `rowid`.
  addColumnIfMissing(raw, "spine_events", "event_seq", "INTEGER");
  raw.exec(`
    WITH pending AS (
      SELECT rowid, ROW_NUMBER() OVER (ORDER BY rowid) AS ordinal
        FROM spine_events
       WHERE event_seq IS NULL
    ), current AS (
      SELECT COALESCE(MAX(event_seq), 0) AS max_seq
        FROM spine_events
    )
    UPDATE spine_events
       SET event_seq = (
         SELECT current.max_seq + pending.ordinal
           FROM pending, current
          WHERE pending.rowid = spine_events.rowid
       )
     WHERE rowid IN (SELECT rowid FROM pending)
  `);
  migrateSpineSourceColumns(raw, opts);
  // blob_bindings gains a json_path column (RFC 6901 JSON Pointer or
  // '@record' pseudo-path). Required for lossless binary extraction
  // during sqlite→postgres migration; see
  // docs/reference/binary-content-invariant-design-brief.md §4.6. Legacy rows
  // backfill with '@record' (their existing record-level semantics).
  migrateBlobBindingsJsonPath(scope, raw, opts);
  migrateConnectorSyncStateInstanceColumns(scope, raw, opts);
  migrateConnectorDetailGapInstanceColumns(scope, raw, opts);
  migrateRecordStorageInstanceColumns(scope, raw, opts);
  // Pre-existing DBs predate changes_floor. Seed it at each stream's head so
  // every older changes_since token expires once (clients re-sync from
  // `beginning`): history may already have been pruned or compacted, and the
  // floor cannot tell. The column and seed commit together so an interrupted
  // seed cannot leave a column that makes the next startup skip it.
  raw.transaction(() => {
    if (addColumnIfMissing(raw, "version_counter", "changes_floor", "INTEGER NOT NULL DEFAULT 0")) {
      raw.exec(
        `UPDATE version_counter
            SET changes_floor = MAX(max_version,
              COALESCE((SELECT MAX(rc.version) FROM record_changes rc
                         WHERE rc.connector_instance_id = version_counter.connector_instance_id
                           AND rc.stream = version_counter.stream), 0),
              COALESCE((SELECT MAX(r.version) FROM records r
                         WHERE r.connector_instance_id = version_counter.connector_instance_id
                           AND r.stream = version_counter.stream), 0))`
      );
    }
  }).immediate();
  migrateBlobOriginInstanceColumn(scope, raw, opts);
  // The Storage read seeks blobs by the source that stored them, as PostgreSQL already does.
  raw.exec("CREATE INDEX IF NOT EXISTS idx_blobs_instance_blob_id ON blobs(connector_instance_id, blob_id)");
  migrateSemanticSearchInstanceColumns(scope, raw, opts);
  // A legacy vector has no evidence that it was produced from the current
  // normalized input. NULL deliberately forces one guarded refresh.
  addColumnIfMissing(raw, "semantic_search_blob", "input_identity", "TEXT");
  addColumnIfMissing(raw, "semantic_search_rowid", "input_identity", "TEXT");
  migrateLexicalSearchInstanceColumns(scope, raw, opts);
  // Rename ids that older collectors spelled with underscores before any
  // migration below derives identity from a connector id.
  addColumnIfMissing(raw, "acquisition_batches", "superseded_by_batch_id", "TEXT REFERENCES acquisition_batches(batch_id) ON DELETE SET NULL");
  const batchIndex = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_acquisition_batches_owner_connector_artifact'").get<{ sql: string }>();
  if (!batchIndex?.sql.includes("superseded_by_batch_id")) {
    raw.exec(`DROP INDEX IF EXISTS idx_acquisition_batches_owner_connector_artifact;
      CREATE UNIQUE INDEX idx_acquisition_batches_owner_connector_artifact
      ON acquisition_batches(owner_subject_id, connector_id, artifact_sha256)
      WHERE artifact_sha256 IS NOT NULL AND superseded_by_batch_id IS NULL`);
  }
  addColumnIfMissing(raw, "manual_import_sets", "requested_connection_id",
    "TEXT REFERENCES connector_instances(connector_instance_id) ON DELETE CASCADE");
  raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_import_sets_source_hash
    ON manual_import_sets(COALESCE(connection_id, requested_connection_id), set_hash) WHERE released = 0;
    DROP INDEX IF EXISTS idx_manual_import_sets_active_hash;
    DROP INDEX IF EXISTS idx_manual_import_sets_new_source_hash;`);
  const connectorIdRename = migrateRenamedConnectorIdsSqlite(raw, () => opts.preparing?.start());
  const connectorIdRenameSummary = describeConnectorIdRename(connectorIdRename);
  if (connectorIdRenameSummary) {
    console.warn(`[db] ${connectorIdRenameSummary}`);
  }
  migrateLocalDeviceConnectorInstances(scope, raw, opts);
  migrateRecordSemanticTimeColumn(raw);
  // Deliberately nullable: existing writes do not prove when a record was first copied.
  addColumnIfMissing(raw, "records", "first_copied_at", "TEXT");
  // NULL for every row an owner's delete has not erased, so existing rows need no value.
  addColumnIfMissing(raw, "records", "erased_kept_fields", "TEXT");
  addColumnIfMissing(raw, "record_changes", "erased_kept_fields", "TEXT");
  // NULL on a cursor issued before this: a delete then drops it on its record key alone.
  addColumnIfMissing(raw, "rs_opaque_cursors", "connector_instance_ids", "TEXT");
  addColumnIfMissing(raw, "rs_opaque_cursors", "stream", "TEXT");
  // SQLite stores the CREATE statement without IF NOT EXISTS. Keep the
  // already-current definitions rather than rebuilding their index trees on every boot.
  const existingIndex = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?");
  for (const [name, tableAndColumns] of [
    ["idx_records_lookup", "records(connector_instance_id, stream, record_key)"],
    ["idx_records_version", "records(connector_instance_id, stream, version)"],
    ["idx_record_changes_record", "record_changes(connector_instance_id, stream, record_key, version)"],
    ["idx_blob_bindings_record", "blob_bindings(connector_instance_id, stream, record_key)"],
  ] as const) {
    const wanted = `CREATE INDEX ${name} ON ${tableAndColumns}`;
    const current = existingIndex.get<{ sql: string | null }>(name);
    if (current?.sql === wanted) {
      continue;
    }
    notePendingIndexBuild(raw, opts, name, tableAndColumns.split("(")[0]!, true);
    if (current) {
      raw.exec(`DROP INDEX ${name}`);
    }
    raw.exec(wanted);
  }
  for (const [index, table] of [
    ["idx_records_semantic_time", "records"], ["idx_records_placement_time", "records"],
    ["idx_records_placement_missing", "records"], ["idx_records_canonical_count", "records"],
    ["idx_record_changes_emitted", "record_changes"],
  ] as const) notePendingIndexBuild(raw, opts, index, table);
  raw.exec(`
CREATE INDEX IF NOT EXISTS idx_records_semantic_time ON records(connector_instance_id, stream, (COALESCE(NULLIF(semantic_time, ''), emitted_at)) DESC, record_key DESC);
CREATE INDEX IF NOT EXISTS idx_records_placement_time ON records(connector_instance_id, stream, (COALESCE(NULLIF(semantic_time, ''), first_copied_at)) DESC, record_key DESC)
  WHERE COALESCE(NULLIF(semantic_time, ''), first_copied_at) IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_records_placement_missing ON records(connector_instance_id, stream)
  WHERE deleted = 0 AND COALESCE(NULLIF(semantic_time, ''), first_copied_at) IS NULL;
CREATE INDEX IF NOT EXISTS idx_records_canonical_count ON records(connector_instance_id, deleted, stream, emitted_at);
CREATE INDEX IF NOT EXISTS idx_record_changes_emitted ON record_changes(connector_instance_id, stream, emitted_at);
`);
  migrateSchedulerInstanceColumns(scope, raw);
  migrateRunHistoryRename(scope, raw);
  migrateRunHistoryCompletedAtNullable(raw);
  // Build after both legacy run_history rebuilds, which create the old indexes.
  // No JSON expression in this index: it changes no admission or write semantics.
  notePendingIndexBuild(raw, opts, "idx_run_history_scheduled_status_completed", "run_history");
  raw.exec(`
CREATE INDEX IF NOT EXISTS idx_run_history_scheduled_status_completed
  ON run_history(connector_instance_id, status, completed_at DESC, id DESC) WHERE scheduler_managed;
`);
  // After both run_history rebuilds above: they copy an explicit column list
  // and would drop a column added earlier. Additive and nullable; rows that
  // predate it read NULL until the startup actor backfill reaches them.
  addColumnIfMissing(raw, "run_history", "actor_type", "TEXT");
  migrateConnectorMaintenanceCursorNameCheck(raw);
  migrateLegacyConnectorInstancesToDefaultAccount(scope, raw, opts);
  migrateConnectorInstancesSourceKindCheck(scope, raw, opts);
  migrateConnectorInstancesSourceKindBrowserCollector(raw, opts);
  migrateConnectorInstancesStatusDraft(raw, opts);
  // These legacy migrations rebuild connector_instances from fixed column
  // lists. Re-add projection metadata and collection revisions after the final
  // rebuild so state writes and the new run-sequence reference survive boot.
  addColumnIfMissing(raw, "connector_instances", "manifest_generation", "INTEGER NOT NULL DEFAULT 0");
  ensureCollectionRevisionColumns(raw);
  repairCollectionRunSequencesForeignKey(raw);
  reconcileRunOrderCounters(scope, raw);
  migrateRecordRejectionBytePayload(scope, raw);
  migratePeopleOidcIdentityClient(raw);
  migrateOAuthAuthorizationCodeIssuer(raw);
  migrateGrantLifecycleReportTimes(raw);
  migrateConnectorCredentialKindCheck(raw, opts);
  migrateConnectorCredentialStatusRejected(raw, opts);
  migrateConnectorCredentialKindCheckAccessTokenApiKey(raw, opts);
  // NULL preserves the honest "unknown" state for credentials written before
  // latest-transition provenance existed; no historical actor is invented.
  addColumnIfMissing(raw, "connector_instance_credentials", "state_change_json", "TEXT");
  addColumnIfMissing(raw, "connector_instance_credentials", "saved_after_run", "INTEGER");
  migrateClientEventSubscriptionAuthority(raw);
  ensureClientEventSubscriptionAuthorityIndex(raw);
  removeStoredIdsFromQueuedAppNotices(scope, raw);
  addColumnIfMissing(raw, "client_event_queue", "delivery_claim_id", "TEXT");
  addColumnIfMissing(raw, "client_event_queue", "delivery_claim_until", "TEXT");
  // Additive and NULL-tolerant: rows written before this column existed read
  // as NULL, which the sweep treats as orphaned because no live process
  // claims them. See the column comment on manual_upload_artifacts.
  addColumnIfMissing(raw, "manual_upload_artifacts", "owner_epoch", "TEXT");
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_spine_events_run_terminal
      ON spine_events(run_id, event_type, event_seq DESC)
      WHERE run_id IS NOT NULL
        AND event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled', 'run.abandoned')`
  );
  // Boot-epoch reconciliation idempotency: at most one run.abandoned per
  // orphaned run.started.event_id. A retry of the boot reconciler hits
  // the unique-violation, which the runtime catches by constraint name
  // (sqlite_constraint_unique with INDEX spine_run_abandoned_cause_unique)
  // and treats as no-op. See docs/run-reconciliation-design-brief.md section 3.5.
  raw.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS spine_run_abandoned_cause_unique
      ON spine_events(json_extract(data_json, '$.caused_by_event_id'))
      WHERE event_type = 'run.abandoned'`
  );
  raw.exec(
    // SQLite uses it only for a statement that also says "event_seq IS NOT NULL". Without that, taking the next number
    // for an event reads the whole history.
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_spine_events_seq ON spine_events(event_seq) WHERE event_seq IS NOT NULL"
  );
  // Each start looks through the run starts for runs the last one left open
  // (lib/controller-boot.ts); without this it reads the whole history.
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_spine_events_run_started
      ON spine_events(event_seq)
      WHERE event_type = 'run.started'`
  );
  // Terminal-run events are the fold source for the connector-summary
  // per-stream evidence; this seq-leading partial index serves the fold's
  // max-seq and delta-range reads (idx_spine_events_run_terminal leads with
  // run_id and cannot). Created here, AFTER the event_seq migration above —
  // a pre-event_seq legacy DB has no such column yet.
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_spine_events_terminal_seq
      ON spine_events(event_seq)
      WHERE event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')`
  );
  // Scoped terminal-fact fold source: adds a first-class, indexed
  // connector_instance_id column to spine_events so the connector-summary
  // fold (connector-summary-read-model.ts) can filter its terminal high-water
  // and delta reads to exactly the requested connections at the SQL level,
  // instead of scanning every connection's terminal history in memory. The
  // column is additive/nullable — most spine event types (grants, tokens,
  // interactions, traces) legitimately carry no connection attribution and
  // stay NULL; the fold's existing "refused" counter already treats an
  // unattributed terminal event as intentionally unattributable, not an
  // error. Populated at write time in lib/spine.ts from the same
  // data.connector_instance_id/connection_id payload field
  // addRunConnectionIdentity already stamps onto run.* events — no new
  // write-path derivation, only promoting an existing value to a column.
  // Spec: openspec/changes/reconcile-active-summary-evidence/specs/
  //       reference-connector-instances/spec.md
  addColumnIfMissing(raw, "grants", "trust_signal_json", "TEXT");
  addColumnIfMissing(raw, "lexical_search_meta", "indexed_through_version", "INTEGER");
  // How far the index by meaning is (see the PostgreSQL schema). NULL: read all records again.
  addColumnIfMissing(raw, "semantic_search_meta", "indexed_through_version", "INTEGER");
  addColumnIfMissing(raw, "semantic_search_meta", "indexed_identity", "TEXT");
  addColumnIfMissing(raw, "semantic_search_meta", "full_check_revision", "INTEGER");
  addColumnIfMissing(raw, "semantic_search_backfill_progress", "indexed_through_version", "INTEGER");
  addColumnIfMissing(raw, "semantic_search_backfill_progress", "indexed_identity", "TEXT");
  addColumnIfMissing(raw, "semantic_search_backfill_progress", "cursor_key", "TEXT");
  addColumnIfMissing(raw, "semantic_search_backfill_progress", "full_check_revision", "INTEGER");
  // A reset ends the stream's version sequence, so its positions go in the same transaction: a stop before the
  // reset has cleared the index too would else leave a position that the new records can pass.
  raw.exec(`
    CREATE TRIGGER IF NOT EXISTS semantic_search_position_reset AFTER DELETE ON version_counter
    BEGIN
      DELETE FROM semantic_search_meta WHERE connector_instance_id = OLD.connector_instance_id AND stream = OLD.stream;
      DELETE FROM semantic_search_backfill_progress WHERE connector_instance_id = OLD.connector_instance_id AND stream = OLD.stream;
    END;
  `);
  addColumnIfMissing(raw, "spine_events", "connector_instance_id", "TEXT");
  // Terminal provenance is source-bound, not projection-bound. This trigger
  // shares SQLite's single-writer ordering with registry mutation. It accepts
  // the normalized column or the event payload identity, so every normal
  // terminal append reaches the same source boundary. Pre-column rows are
  // deliberately not backfilled with a generation and remain historical.
  addColumnIfMissing(raw, "spine_events", "manifest_generation", "INTEGER");
  raw.exec(`
    DROP TRIGGER IF EXISTS stamp_terminal_manifest_generation;
    CREATE TRIGGER stamp_terminal_manifest_generation
    AFTER INSERT ON spine_events
    WHEN NEW.manifest_generation IS NULL
      AND NEW.event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')
    BEGIN
      UPDATE spine_events
         SET connector_instance_id = COALESCE(
               NULLIF(NEW.connector_instance_id, ''),
               NULLIF(json_extract(NEW.data_json, '$.connector_instance_id'), ''),
               NULLIF(json_extract(NEW.data_json, '$.connection_id'), '')
             ),
             manifest_generation = (
           SELECT manifest_generation
             FROM connector_instances
            WHERE connector_instance_id = COALESCE(
              NULLIF(NEW.connector_instance_id, ''),
              NULLIF(json_extract(NEW.data_json, '$.connector_instance_id'), ''),
              NULLIF(json_extract(NEW.data_json, '$.connection_id'), '')
            )
         )
       WHERE event_id = NEW.event_id;
    END;
  `);
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_spine_events_terminal_instance_seq
      ON spine_events(connector_instance_id, event_seq)
      WHERE event_type IN ('run.completed', 'run.failed', 'run.browser_surface_failed', 'run.cancelled')
        AND connector_instance_id IS NOT NULL`
  );
  // Same gap as the Postgres migration's `idx_pg_spine_events_instance_seq`
  // (postgres-storage.ts): `readSqliteDiscoveryContext`'s lifecycle-checkpoint
  // read groups by `connector_instance_id` over EVERY event type, not just
  // the four terminal outcomes the index above covers, so it fell through to
  // an unindexed scan here too. `better-sqlite3` has no statement-timeout
  // cancellation, so this backend never produced the loud
  // `discovery_statement_timeout` symptom Postgres did — just a silent,
  // ever-slower scan as `spine_events` grows. Add the same general index.
  raw.exec(
    `CREATE INDEX IF NOT EXISTS idx_spine_events_instance_seq
      ON spine_events(connector_instance_id, event_seq)
      WHERE connector_instance_id IS NOT NULL`
  );
  ensureAppHistoryIndex(raw);
  // Backfill connector_instance_id for pre-existing TERMINAL rows whose
  // identity already lives in data_json (Sol fourth-verdict P1.1): the
  // scoped fold filters exclusively on the new column, so a legacy
  // terminal row with the column NULL is invisible to the real
  // single-connection route and startup even though its data_json carries
  // a genuine connector_instance_id/connection_id. Unlike the REJECTED
  // per-row `source_kind`/`source_id` backfill pattern above (a full
  // `SELECT` + per-row `UPDATE` that never converged), this is a single
  // bounded, set-based `UPDATE` restricted to the four terminal event
  // types (using the same idx_spine_events_terminal_seq partial index the
  // fold itself relies on, not a full-table scan) and to rows the column
  // has not yet reached — naturally idempotent: after the first
  // successful run this `WHERE` clause matches zero rows on every
  // subsequent boot, so it is safe to run unconditionally every time.
  // Precedence matches `readEventConnectionId` in
  // connector-summary-read-model.ts exactly: `data.connector_instance_id`
  // first, then `data.connection_id`.
  migrateSpineEventsConnectorInstanceIdBackfill(scope, raw, opts);
  migrateGrantRequiredFields(raw);
  fillSqliteGrantDigests(raw);
  upgradeSqliteStoredAccessTokens(raw);
  migrateRetiredCollectionSourceField(raw);
  migrateRunHistoryDeviceRunProvenance(scope, raw);
  // Index gives us a fast lookup-by-approval-id and approximates the
  // UNIQUE constraint on the column (the inline CREATE TABLE form
  // declares it UNIQUE; SQLite's ALTER TABLE ADD COLUMN does not
  // accept UNIQUE inline, so a partial unique index is the equivalent
  // for pre-existing DBs).
  raw.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_consents_approval_id ON pending_consents(approval_id) WHERE approval_id IS NOT NULL"
  );
  raw.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_owner_device_auth_approval_id ON owner_device_auth(approval_id) WHERE approval_id IS NOT NULL"
  );
  // Selection overrides predate reviewed episode batches. Keep legacy
  // single-target rows valid while making batch membership additive.
  addColumnIfMissing(raw, "browser_surface_replacement_selection_overrides", "replacement_batch_id", "TEXT");
  addColumnIfMissing(
    raw,
    "browser_surface_replacement_selection_override_batches",
    "reviewed_artifact_sha256",
    "TEXT NOT NULL DEFAULT ''"
  );
  raw.exec(`
CREATE INDEX IF NOT EXISTS idx_browser_surface_replacement_selection_override_batch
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
  first_event_seq INTEGER NOT NULL,
  last_event_seq INTEGER NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS browser_surface_replacement_selection_override_audit_outbox (
  audit_outbox_id TEXT PRIMARY KEY,
  replacement_batch_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('apply', 'revoke')),
  reviewed_artifact_sha256 TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE(replacement_batch_id, operation)
)`);
  // cimd_client_documents: added for CIMD operator-managed document service.
  // CREATE TABLE IF NOT EXISTS in the base schema handles fresh DBs; this
  // exec ensures the table exists for pre-existing DBs that lack it.
  raw.exec(`
CREATE TABLE IF NOT EXISTS cimd_client_documents (
  document_id    TEXT PRIMARY KEY,
  owner_subject_id TEXT,
  client_name    TEXT,
  redirect_uris  TEXT NOT NULL DEFAULT '[]',
  logo_uri       TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
)`);
  addColumnIfMissing(raw, "cimd_client_documents", "owner_subject_id", "TEXT");
  // run_generation fencing token: monotonic counter that increments each time a
  // new run is admitted for a connector_instance. Existing rows backfill to 1
  // (safe baseline — the column default also ensures new rows without an
  // explicit value start at 1). See docs/research/slvp-ideal-stuck-run-liveness-2026-06-14.md §2.6 / §8.
  addColumnIfMissing(raw, "controller_active_runs", "run_generation", "INTEGER NOT NULL DEFAULT 1");
  raw
    .transaction(() => {
      ensureConnectorSummarySourceRevisionPrimitive(scope, raw);
      installSqliteRecordLiveCounts(scope, raw);
    })
    .immediate();
  // A deleted record's words must leave the full-text index's segments too, not only its results. Set after the
  // migrations above, one of which rebuilds that table; the setting is stored in the database.
  raw.exec("INSERT INTO lexical_search_index(lexical_search_index, rank) VALUES('secure-delete', 1)");
  for (const index of ["idx_lexical_search_rows", "idx_lexical_search_places"]) {
    notePendingIndexBuild(raw, opts, index, "lexical_search_index_content");
  }
  ensureLexicalRowIndexes(raw);
}

/**
 * Lets the server find a record's words, and what a found word belongs to, without reading the whole word index.
 * SQLite's full-text index cannot look its rows up by connection or record, but it keeps them in an ordinary table whose
 * columns are documented (https://sqlite.org/fts5.html, "The Table Contents"): c1 connection, c2 stream, c3 record, c4
 * field, c5 text. Every write still goes through the full-text index; SQLite keeps these indexes right with it, also
 * when an older version of the server writes. SQLite counts that table as its own, so a version that refuses an index
 * must not stop the server: the same statements then read every row, as before.
 *
 * - `idx_lexical_search_rows`: from a record to its rows.
 * - `idx_lexical_search_places`: from a row to its connection, stream, field and record, without the text beside them. A
 *   search asks this for every match. No trigger or table of our own could do it: SQLite does not open a database that
 *   has a trigger on this table.
 */
function ensureLexicalRowIndexes(raw: SqliteDatabase): void {
  try {
    raw.exec("CREATE INDEX IF NOT EXISTS idx_lexical_search_rows ON lexical_search_index_content(c1, c2, c3)");
    raw.exec("CREATE INDEX IF NOT EXISTS idx_lexical_search_places ON lexical_search_index_content(id, c1, c2, c4, c3)");
  } catch (error) {
    console.warn(`[db] Searches and syncs stay slow: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The schema as a serialized database image, built on a private `:memory:`
 * connection that no other code can reach. The build starts from an empty
 * database, so a file created from the image holds no rows from any other
 * database.
 */
function buildPrivateSchemaSnapshot(opts: InitDbOptions): Buffer {
  const seed = openSqliteDatabase(
    Database,
    ":memory:",
    resolveSqliteBusyTimeoutMs(opts.busyTimeoutMs),
    opts,
  ) as unknown as SqliteDatabase;
  try {
    loadVectorExtension(seed);
    buildSqliteSchema(seed, opts);
    return seed.serialize();
  } finally {
    seed.close();
  }
}

/**
 * Create `path` from the schema image, so a fresh database file starts with its
 * schema built. The image is built privately and is never copied from `path`,
 * because another process may be writing to `path` at this moment. Returns false
 * when `path` was not published, and the caller then opens it and builds the
 * schema in place: another process created `path` first (EEXIST), or the
 * filesystem has no hard links. Any other error also returns false; the in-place
 * build then reports a real problem.
 */
function publishFileSchemaSnapshot(path: string, opts: InitDbOptions): boolean {
  if (sqliteMemorySchemaSnapshot === null) {
    sqliteMemorySchemaSnapshot = buildPrivateSchemaSnapshot(opts);
  }
  try {
    publishSchemaSnapshotFile(path, sqliteMemorySchemaSnapshot);
    return true;
  } catch {
    return false;
  }
}

function stampVectorIndexKind(raw: SqliteDatabase, vectorIndexKind: VectorIndexKind): void {
  Object.defineProperty(raw, "vectorIndexKind", {
    configurable: false,
    enumerable: true,
    value: vectorIndexKind,
    writable: false,
  });
}

/**
 * The Activity page finds its days in the whole history of what apps read. This index holds every column that search
 * needs, so SQLite never opens the events themselves, most of whose size is `data_json`. The expressions are the ones
 * `lib/app-history.ts` writes: SQLite reads them from the index only when the text is the same.
 */
export const SQLITE_APP_HISTORY_INDEX = "idx_spine_events_app_history";

function ensureAppHistoryIndex(raw: SqliteDatabase): void {
  try {
    raw.exec(
      `CREATE INDEX IF NOT EXISTS ${SQLITE_APP_HISTORY_INDEX}
        ON spine_events(occurred_at, event_type, client_id, grant_id, subject_id,
          json_extract(data_json, '$.query_shape'), json_extract(data_json, '$.error.code'), trace_id)
        WHERE event_type IN ('disclosure.served','query.rejected','consent.approved','consent.denied','grant.issued','grant.revoked','grant_package.issued','grant_package.revoked','client.deleted')`
    );
  } catch (error) {
    // One old event whose data is not JSON stops the build. The page then reads as slowly as before; the server starts.
    console.warn(`[PDPP] Could not build ${SQLITE_APP_HISTORY_INDEX}; the Activity page stays slow: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function initDb(path = ":memory:", opts: InitDbOptions = {}): DatabaseHandle {
  // Detach, don't close: a previously-returned handle belongs to whoever
  // holds it. See `detachDb()` for why closing here was a cross-instance
  // interference defect.
  detachDb();
  const busyTimeoutMs = resolveSqliteBusyTimeoutMs(opts.busyTimeoutMs);
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const hasMigrationCallback =
    opts.onSchemaMigration !== undefined ||
    opts.onSchemaRetry !== undefined ||
    opts.onEncryptionMigrationStep !== undefined;
  // Test runs only (the RI runner requires PDPP_TEST_PROFILE): a test process
  // opens many fresh databases, and rebuilding the schema for each one cost
  // about 6.6% of the memory gate's CPU. Production opens one database per
  // process and never takes this path. Anything that must observe or change
  // the schema build bypasses it: migration callbacks, encryption, and the
  // test-only source-revision install marker.
  const canUseSchemaSnapshot =
    process.env.PDPP_TEST_PROFILE !== undefined &&
    !hasMigrationCallback &&
    !process.env.PDPP_TEST_SOURCE_REVISION_INSTALL_LOCK_PATH &&
    resolveDatabaseEncryptionKey(opts.encryptionKey) === null;
  const restoredMemorySchema =
    path === ":memory:" && canUseSchemaSnapshot && sqliteMemorySchemaSnapshot !== null;
  let restoredFileSchema = false;
  if (path !== ":memory:" && canUseSchemaSnapshot) {
    if (!existsSync(path) && !existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) {
      restoredFileSchema = publishFileSchemaSnapshot(path, opts);
    }
  }
  const raw = (restoredMemorySchema
    ? new Database(sqliteMemorySchemaSnapshot as Buffer, { timeout: busyTimeoutMs })
    : openSqliteDatabase(Database, path, busyTimeoutMs, opts)) as unknown as SqliteDatabase;
  // This function owns `raw` until it assigns `db`, which is the last step.
  // Closing it on a failure before that point is the only way it is ever closed: `closeDb()` cannot
  // reach a handle that was never published. A previous handle belongs to its
  // caller (see `detachDb()`) and is not touched here.
  try {
    sqliteStoreCacheGeneration += 1;
    sqliteStoreCacheIdentity = `sqlite:${String(path)}:${sqliteStoreCacheGeneration}`;
    raw.pragma(`busy_timeout = ${busyTimeoutMs}`);
    // Deleted content is overwritten with zeros, so it does not stay readable in free pages of the file. Per connection.
    raw.pragma("secure_delete = ON");

    // Performance PRAGMAs — see openspec/changes/add-polyfill-connector-system/
    // design-notes/sqlite-performance-recommendations.md for rationale. WAL is
    // invalid on in-memory DBs.
    if (path !== ":memory:") {
      raw.pragma("journal_mode = WAL");
      raw.pragma("synchronous = NORMAL");
      raw.pragma("temp_store = MEMORY");
      raw.pragma("mmap_size = 268435456");
      raw.pragma("cache_size = -65536");
    }

    registerSqliteFunctions(raw);
    const vectorIndexKind = loadVectorExtension(raw);

    // SQLite connection settings are not part of a serialized database. The
    // schema-building path restores foreign_keys during its migrations; a
    // deserialized connection must restore it explicitly.
    if (restoredMemorySchema || restoredFileSchema) {
      sqliteSchemaSnapshotRestores += 1;
      raw.pragma("foreign_keys = ON");
      stampVectorIndexKind(raw, vectorIndexKind);
      // Publish last: nothing after this line can fail.
      db = withCachedPrepare(raw);
      return db;
    }

    const marker = path === ":memory:" ? undefined : opts.preparing;
    let noted = false;
    // One note from the first long step on, through retries of the schema build, until the start may go on.
    const preparing: PreparingRecordsMarker | undefined = marker && {
      ...marker,
      start() {
        if (!noted) {
          noted = true;
          marker.start();
        }
      },
    };
    try {
      buildSqliteSchema(raw, preparing ? { ...opts, preparing } : opts, vectorIndexKind);
    } finally {
      if (noted) marker?.stop();
    }
    if (
      path === ":memory:" && canUseSchemaSnapshot && !restoredMemorySchema
    ) {
      sqliteMemorySchemaSnapshot = raw.serialize();
    }
    // Stamp the chosen vector-index backend onto `raw` so the wrapped db
    // exposes it to search-semantic.js without re-probing. The Proxy's
    // get-handler falls through to Reflect for non-`prepare` properties,
    // so direct property reads like `db.vectorIndexKind` work.
    stampVectorIndexKind(raw, vectorIndexKind);
    // Publish last: nothing after this line can fail.
    db = withCachedPrepare(raw);
    return db;
  } catch (error) {
    try {
      raw.close();
    } catch {
      /* best-effort: report the bootstrap error, not the close error */
    }
    if (error instanceof Error && error.message.startsWith(`Migration ${CONNECTOR_ID_RENAME_MIGRATION_ID} failed`)) {
      throw new Error(`Failed to initialize store ${path}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}
