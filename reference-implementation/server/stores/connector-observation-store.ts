// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Diagnostic records for completed connector runs (Collection Profile v0.2.0,
 * data-connectors docs spec sections 5.10.3 and 5.10.4).
 *
 * A record holds one run's ObservationSnapshot, the DONE.error.basis the
 * connector cited and the diagnostic descriptors the run declared, with the run
 * and connection identity. Those are the diagnosis inputs. The diagnosis itself
 * is never stored: a read derives it with `deriveDiagnosis`, so it cannot
 * disagree with the facts beside it. The store writes no other field: no raw
 * connector line, provider prose, free-form DONE text or credential. Retirement flags and runtime defects are
 * stored as the typed runtime supplied them.
 *
 * Bounds:
 * - At most CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR records per connection
 *   (connector_instance_id), counted across the connector_id's retired
 *   spellings. A connection is one running connector, so this keeps the
 *   spec's bound ("the diagnostic storage that it keeps per connector",
 *   Collection Profile section 5.10.4) per connection. One account's runs
 *   never push out another account's records, whether both belong to one
 *   person or to two. Surplus records are pruned in the same transaction as
 *   the write that creates them.
 * - A record's serialized payload is at most CONNECTOR_OBSERVATION_RECORD_MAX_BYTES.
 *   A larger record is rejected before any database access. Total payload per
 *   connection is therefore at most 8 MiB plus fixed row overhead.
 *
 * Whose records: `get` and `list` take the person's scope and return only the
 * records of that person's connections. `put` does not take a scope yet.
 *
 * Ordering is `recorded_seq`, a per-connector sequence this store assigns inside
 * the write transaction (unique per connector_id, shared by its connections). Connector-provided timestamps are never used.
 *
 * Concurrency: SQLite writes run under BEGIN IMMEDIATE. PostgreSQL writes take a
 * transaction-scoped advisory lock keyed by connector_id, which serializes
 * writers in every process that shares the database.
 */

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged, writeTransaction } from "../../lib/db.ts";
import { RECOVERY_ACTIONS } from "../../runtime/connector-gap-bounding.ts";
import {
  type Diagnosis,
  type DiagnosticDescriptors,
  deriveDiagnosis,
  isObservedFact,
  isRuntimeDefect,
  ObservationContractError,
  type ObservationSnapshot,
  validateDiagnosticDescriptors,
} from "../../runtime/observations.ts";
import {
  type PersonScope,
  postgresPersonConnectionFilter,
  requirePersonScope,
  sqlitePersonConnectionFilter,
} from "../person-scope.ts";
import { connectorObservationSpellings } from "../connector-id-rename-migration.ts";
import {
  getStorageBackendKind,
  isPostgresStorageBackend,
  postgresQuery,
  withPostgresTransaction,
} from "../postgres-storage.ts";

/** The newest records kept per connection (the name predates the per-connection rule). */
export const CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR = 8;
export const CONNECTOR_OBSERVATION_RECORD_MAX_BYTES = 1024 * 1024;

const RECORD_VERSION = 1;
export const OBSERVATION_IDENTITY_MAX_LENGTH = 256;
const LOCK_NAMESPACE = "connector_observation_runs:";

export type ConnectorObservationStoreErrorCode = "record_invalid" | "record_oversize" | "record_conflict";

/** Bounded error. The message names a rule, never the rejected record's content. */
export class ConnectorObservationStoreError extends Error {
  readonly code: ConnectorObservationStoreErrorCode;

  constructor(code: ConnectorObservationStoreErrorCode, message: string) {
    super(message);
    this.name = "ConnectorObservationStoreError";
    this.code = code;
  }
}

export interface ConnectorObservationRunKey {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly runId: string;
}

export interface ConnectorObservationRunInput extends ConnectorObservationRunKey {
  /** The descriptors the run declared, so a read can resolve the steps, rules and expectations facts name. */
  readonly descriptors: DiagnosticDescriptors;
  /** DONE.error.basis. Empty when the connector cited none, or when the owner ended the run. */
  readonly doneBasis: readonly string[];
  readonly snapshot: ObservationSnapshot;
}

export interface ConnectorObservationRunRecord extends ConnectorObservationRunInput {
  /** Derived from the stored inputs on every read. Never persisted. */
  readonly diagnosis: Diagnosis;
  /** Runtime clock at write time. Ordering uses the store's recorded sequence, not this value. */
  readonly recordedAt: string;
}

export interface ListConnectorObservationRunsInput {
  readonly connectorId: string;
  /** Omitted: every instance of the connector that the person owns. */
  readonly connectorInstanceId?: string;
  /** Clamped to CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR. */
  readonly limit?: number;
}

export interface ConnectorObservationRunStore {
  get: (scope: PersonScope, key: ConnectorObservationRunKey) => Promise<ConnectorObservationRunRecord | null>;
  /** Newest first, by recorded sequence. */
  list: (scope: PersonScope, input: ListConnectorObservationRunsInput) => Promise<ConnectorObservationRunRecord[]>;
  /**
   * Writes one completed run. A repeat of the same key with the same payload
   * is a no-op. The same key with a different payload rejects with
   * `record_conflict`. The connection must belong to the caller's scope.
   */
  put: (scope: PersonScope, record: ConnectorObservationRunInput) => Promise<void>;
}

interface RunRow {
  connector_id: string;
  connector_instance_id: string;
  payload_json: string;
  recorded_at: string;
  run_id: string;
}

interface PayloadRow {
  payload_json: string;
}

interface NextSequenceRow {
  next_seq: number | string;
}

// Sequence allocation, reads and retention share the group order across spellings,
// with connector_id breaking any sequence ties.
// Static SQL per backend. Every statement binds every value; the only literal
// is the fixed record version, which is a column constant.
//
// Reads (`get`, `list`) apply the person filter, so a person reads only the run
// records of their own connections. The write statements below do not take a
// scope yet: the runtime write path gets its scope in a later change.
// Retention prunes within one connection (connector_instance_id), across the
// connector_id's retired spellings.
// nextSequence is install-wide (the unique index (connector_id, recorded_seq) is per connector, not per person).
const SQLITE_NEXT_SEQUENCE_SQL =
  "SELECT COALESCE(MAX(recorded_seq), 0) + 1 AS next_seq FROM connector_observation_runs WHERE connector_id IN (SELECT value FROM json_each(?))";
const POSTGRES_NEXT_SEQUENCE_SQL =
  "SELECT COALESCE(MAX(recorded_seq), 0) + 1 AS next_seq FROM connector_observation_runs WHERE connector_id = ANY($1::text[])";

// Write SQL scoped to the caller's connections. Each function builds SQL that
// includes the person filter so writes are gated to connections the caller owns.
function sqliteWriteSql(scope: PersonScope) {
  const mine = sqlitePersonConnectionFilter(scope);
  return {
    binds: mine.binds,
    // Check whether a row for this run already exists in the person's connections.
    existing: `SELECT payload_json FROM connector_observation_runs WHERE connector_id = ? AND connector_instance_id = ? AND run_id = ? AND ${mine.sql}`,
    // INSERT ... SELECT ... WHERE <person_filter> rejects writes for connections outside the caller's scope.
    insert: `INSERT INTO connector_observation_runs (connector_id, connector_instance_id, run_id, recorded_seq, record_version, recorded_at, payload_json) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${sqlitePersonConnectionFilter(scope, "?").sql}`,
    insertInstanceBinds: sqlitePersonConnectionFilter(scope, "?").binds,
    // Prune only within the caller's connections.
    prune: `DELETE FROM connector_observation_runs WHERE connector_id IN (SELECT value FROM json_each(?)) AND connector_instance_id = ? AND (connector_id, recorded_seq) NOT IN (SELECT connector_id, recorded_seq FROM connector_observation_runs WHERE connector_id IN (SELECT value FROM json_each(?)) AND connector_instance_id = ? ORDER BY recorded_seq DESC, connector_id ASC LIMIT ?) AND ${mine.sql}`,
  };
}

function postgresWriteSql(scope: PersonScope) {
  // existing: $1=connectorId, $2=instanceId, $3=runId, $4=personId
  const existing = postgresPersonConnectionFilter(scope, 4);
  // insert: values $1-$7, person filter checks $2 (the connector_instance_id value being inserted), $8=personId
  const insert = postgresPersonConnectionFilter(scope, 8, "$2");
  // prune: $1=spellings, $2=spellings, $3=limit, $4=instanceId, $5=personId
  const prune = postgresPersonConnectionFilter(scope, 5);
  return { existing, insert, prune };
}

function sqliteReadSql(scope: PersonScope) {
  const mine = sqlitePersonConnectionFilter(scope);
  return {
    binds: mine.binds,
    get: `SELECT connector_id, connector_instance_id, run_id, recorded_at, payload_json FROM connector_observation_runs WHERE connector_id IN (SELECT value FROM json_each(?)) AND connector_instance_id = ? AND run_id = ? AND ${mine.sql} ORDER BY recorded_seq DESC, connector_id ASC LIMIT 1`,
    listAllInstances: `SELECT connector_id, connector_instance_id, run_id, recorded_at, payload_json FROM connector_observation_runs WHERE connector_id IN (SELECT value FROM json_each(?)) AND ${mine.sql} ORDER BY recorded_seq DESC, connector_id ASC LIMIT ?`,
    listOneInstance: `SELECT connector_id, connector_instance_id, run_id, recorded_at, payload_json FROM connector_observation_runs WHERE connector_id IN (SELECT value FROM json_each(?)) AND connector_instance_id = ? AND ${mine.sql} ORDER BY recorded_seq DESC, connector_id ASC LIMIT ?`,
  };
}

// PostgreSQL: the person is the numbered value just before the limit, as each statement shows.
function postgresReadSql(scope: PersonScope) {
  const get = postgresPersonConnectionFilter(scope, 4);
  const listAll = postgresPersonConnectionFilter(scope, 2);
  const listOne = postgresPersonConnectionFilter(scope, 3);
  return {
    get: `SELECT connector_id, connector_instance_id, run_id, recorded_at, payload_json FROM connector_observation_runs WHERE connector_id = ANY($1::text[]) AND connector_instance_id = $2 AND run_id = $3 AND ${get.sql} ORDER BY recorded_seq DESC, connector_id ASC LIMIT 1`,
    getParam: get.param,
    listAllInstances: `SELECT connector_id, connector_instance_id, run_id, recorded_at, payload_json FROM connector_observation_runs WHERE connector_id = ANY($1::text[]) AND ${listAll.sql} ORDER BY recorded_seq DESC, connector_id ASC LIMIT $3`,
    listAllParam: listAll.param,
    listOneInstance: `SELECT connector_id, connector_instance_id, run_id, recorded_at, payload_json FROM connector_observation_runs WHERE connector_id = ANY($1::text[]) AND connector_instance_id = $2 AND ${listOne.sql} ORDER BY recorded_seq DESC, connector_id ASC LIMIT $4`,
    listOneParam: listOne.param,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSnapshot(value: unknown): value is ObservationSnapshot {
  return (
    isRecord(value) &&
    Array.isArray(value.facts) &&
    Array.isArray(value.defects) &&
    typeof value.truncated === "boolean" &&
    (value.connector_suggestions === undefined || isConnectorSuggestions(value.connector_suggestions))
  );
}

/** Element-level check. It runs after the size bound, so a huge record is refused before it is validated. */
function hasValidElements(snapshot: ObservationSnapshot): boolean {
  return snapshot.facts.every(isObservedFact) && snapshot.defects.every(isRuntimeDefect);
}

function isConnectorSuggestions(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every(
      (suggestion: unknown) =>
        isRecord(suggestion) &&
        Object.keys(suggestion).every((key) => key === "attribution" || key === "action" || key === "origin") &&
        suggestion.attribution === "connector" &&
        typeof suggestion.action === "string" &&
        RECOVERY_ACTIONS.has(suggestion.action) &&
        (suggestion.origin === "skip_result" || suggestion.origin === "done_error")
    )
  );
}

function invalid(message: string): ConnectorObservationStoreError {
  return new ConnectorObservationStoreError("record_invalid", message);
}

function requireIdentity(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > OBSERVATION_IDENTITY_MAX_LENGTH) {
    throw invalid(
      `connector observation ${field} must be a non-blank string of at most ${OBSERVATION_IDENTITY_MAX_LENGTH} characters`
    );
  }
  return value;
}

function requireKey(key: ConnectorObservationRunKey): ConnectorObservationRunKey {
  return {
    connectorId: requireIdentity("connectorId", key.connectorId),
    connectorInstanceId: requireIdentity("connectorInstanceId", key.connectorInstanceId),
    runId: requireIdentity("runId", key.runId),
  };
}

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR;
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw invalid("connector observation limit must be a positive integer");
  }
  return Math.min(limit, CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR);
}

/**
 * Validates a record and serializes exactly the persisted fields. Every check
 * runs here, before any database access, so a rejected record mutates nothing.
 */
function encodeRecord(input: ConnectorObservationRunInput): {
  key: ConnectorObservationRunKey;
  payload: string;
} {
  const key = requireKey(input);
  if (!(isSnapshot(input.snapshot) && isStringArray(input.doneBasis))) {
    throw invalid("connector observation snapshot and basis must match the runtime shapes");
  }
  let descriptors: DiagnosticDescriptors;
  try {
    descriptors = validateDiagnosticDescriptors(input.descriptors);
  } catch (error) {
    if (error instanceof ObservationContractError) {
      throw invalid("connector observation descriptors must match the runtime shape");
    }
    throw error;
  }
  const { facts, defects, truncated, connector_suggestions } = input.snapshot;
  const payload = JSON.stringify({
    descriptors,
    doneBasis: input.doneBasis,
    snapshot: { defects, facts, truncated, ...(connector_suggestions === undefined ? {} : { connector_suggestions }) },
  });
  if (Buffer.byteLength(payload, "utf8") > CONNECTOR_OBSERVATION_RECORD_MAX_BYTES) {
    throw new ConnectorObservationStoreError(
      "record_oversize",
      `connector observation record exceeds ${CONNECTOR_OBSERVATION_RECORD_MAX_BYTES} bytes`
    );
  }
  if (!hasValidElements(input.snapshot)) {
    throw invalid("connector observation facts and defects must match the runtime shapes");
  }
  return { key, payload };
}

function decodeRow(row: RunRow): ConnectorObservationRunRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    throw invalid("stored connector observation record is malformed");
  }
  if (
    !(
      isRecord(parsed) &&
      isSnapshot(parsed.snapshot) &&
      hasValidElements(parsed.snapshot) &&
      isStringArray(parsed.doneBasis)
    )
  ) {
    throw invalid("stored connector observation record is malformed");
  }
  let descriptors: DiagnosticDescriptors;
  try {
    descriptors = validateDiagnosticDescriptors(parsed.descriptors);
  } catch {
    throw invalid("stored connector observation record is malformed");
  }
  return {
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    descriptors,
    diagnosis: deriveDiagnosis({ basis: parsed.doneBasis, descriptors, facts: parsed.snapshot.facts }),
    doneBasis: parsed.doneBasis,
    recordedAt: row.recorded_at,
    runId: row.run_id,
    snapshot: parsed.snapshot,
  };
}

/**
 * A list must not fail for one unreadable row. The row is skipped, and a direct
 * `get` of its key still reports `record_invalid`.
 */
function decodeReadableRows(rows: readonly RunRow[]): ConnectorObservationRunRecord[] {
  const records: ConnectorObservationRunRecord[] = [];
  for (const row of rows) {
    try {
      records.push(decodeRow(row));
    } catch {
      // Skipped on purpose; see above.
    }
  }
  return records;
}

function assertSamePayload(stored: string, incoming: string): void {
  if (stored !== incoming) {
    throw new ConnectorObservationStoreError(
      "record_conflict",
      "connector observation run is already recorded with different content"
    );
  }
}

/**
 * The SQLite store runs synchronously. A throw still reaches the caller as a
 * rejected promise, the same contract the Postgres methods have.
 */
function settle<T>(step: () => T): Promise<T> {
  try {
    return Promise.resolve(step());
  } catch (error) {
    return Promise.reject(error);
  }
}

function createSqliteConnectorObservationRunStore(): ConnectorObservationRunStore {
  return {
    get(scope: PersonScope, input: ConnectorObservationRunKey): Promise<ConnectorObservationRunRecord | null> {
      return settle(() => {
        const sql = sqliteReadSql(requirePersonScope(scope));
        const key = requireKey(input);
        const [row] = [
          ...iterateDynamicSqlAcknowledged<RunRow>(sql.get, [
            JSON.stringify(connectorObservationSpellings(key.connectorId)),
            key.connectorInstanceId,
            key.runId,
            ...sql.binds,
          ]),
        ];
        return row ? decodeRow(row) : null;
      });
    },
    list(scope: PersonScope, input: ListConnectorObservationRunsInput): Promise<ConnectorObservationRunRecord[]> {
      return settle(() => {
        const sql = sqliteReadSql(requirePersonScope(scope));
        const connectorId = requireIdentity("connectorId", input.connectorId);
        const limit = boundedLimit(input.limit);
        const spellings = JSON.stringify(connectorObservationSpellings(connectorId));
        const rows =
          input.connectorInstanceId === undefined
            ? [...iterateDynamicSqlAcknowledged<RunRow>(sql.listAllInstances, [spellings, ...sql.binds, limit])]
            : [
                ...iterateDynamicSqlAcknowledged<RunRow>(sql.listOneInstance, [
                  spellings,
                  requireIdentity("connectorInstanceId", input.connectorInstanceId),
                  ...sql.binds,
                  limit,
                ]),
              ];
        return decodeReadableRows(rows);
      });
    },
    put(scope: PersonScope, input: ConnectorObservationRunInput): Promise<void> {
      return settle(() => {
        requirePersonScope(scope);
        const { key, payload } = encodeRecord(input);
        const recordedAt = new Date().toISOString();
        const spellings = JSON.stringify(connectorObservationSpellings(key.connectorId));
        const sql = sqliteWriteSql(scope);
        writeTransaction(() => {
          const [existing] = [
            ...iterateDynamicSqlAcknowledged<PayloadRow>(sql.existing, [
              key.connectorId,
              key.connectorInstanceId,
              key.runId,
              ...sql.binds,
            ]),
          ];
          if (existing) {
            assertSamePayload(existing.payload_json, payload);
            return;
          }
          // REVIEWED-DYNAMIC: nextSequence is install-wide (per connector_id), no person filter.
          const [sequence] = [...iterateDynamicSqlAcknowledged<NextSequenceRow>(SQLITE_NEXT_SEQUENCE_SQL, [spellings])];
          // REVIEWED-DYNAMIC: INSERT ... SELECT ... WHERE <person_filter>; rejects when connection is outside scope.
          const inserted = execDynamicSqlAcknowledged(sql.insert, [
            key.connectorId,
            key.connectorInstanceId,
            key.runId,
            Number(sequence?.next_seq ?? 1),
            RECORD_VERSION,
            recordedAt,
            payload,
            key.connectorInstanceId,
            ...sql.insertInstanceBinds,
          ]);
          if (inserted.changes === 0) {
            throw new ConnectorObservationStoreError(
              "record_invalid",
              "connector observation connection is outside the caller's scope"
            );
          }
          // REVIEWED-DYNAMIC: prune is per connection, across its spellings, within the caller's scope.
          execDynamicSqlAcknowledged(sql.prune, [
            spellings,
            key.connectorInstanceId,
            spellings,
            key.connectorInstanceId,
            CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR,
            ...sql.binds,
          ]);
        });
      });
    },
  };
}

function createPostgresConnectorObservationRunStore(writeTimeoutMs: number): ConnectorObservationRunStore {
  return {
    async get(scope: PersonScope, input: ConnectorObservationRunKey): Promise<ConnectorObservationRunRecord | null> {
      const sql = postgresReadSql(requirePersonScope(scope));
      const key = requireKey(input);
      const result = await postgresQuery<RunRow>(sql.get, [
        connectorObservationSpellings(key.connectorId),
        key.connectorInstanceId,
        key.runId,
        sql.getParam,
      ]);
      const [row] = result.rows;
      return row ? decodeRow(row) : null;
    },
    async list(scope: PersonScope, input: ListConnectorObservationRunsInput): Promise<ConnectorObservationRunRecord[]> {
      const sql = postgresReadSql(requirePersonScope(scope));
      const connectorId = requireIdentity("connectorId", input.connectorId);
      const limit = boundedLimit(input.limit);
      const result =
        input.connectorInstanceId === undefined
          ? await postgresQuery<RunRow>(sql.listAllInstances, [
              connectorObservationSpellings(connectorId),
              sql.listAllParam,
              limit,
            ])
          : await postgresQuery<RunRow>(sql.listOneInstance, [
              connectorObservationSpellings(connectorId),
              requireIdentity("connectorInstanceId", input.connectorInstanceId),
              sql.listOneParam,
              limit,
            ]);
      return decodeReadableRows(result.rows);
    },
    async put(scope: PersonScope, input: ConnectorObservationRunInput): Promise<void> {
      requirePersonScope(scope);
      const { key, payload } = encodeRecord(input);
      const recordedAt = new Date().toISOString();
      const sql = postgresWriteSql(scope);
      await withPostgresTransaction(async (client) => {
        // The record is optional reporting, and the runtime waits for this write
        // before it publishes a terminal result. Bound the wait for the writer lock
        // and the work itself, so a stalled writer fails this put, and the server
        // cancels its own query. Transaction-local, so the pooled client is not
        // left with the setting.
        await client.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)", [
          String(writeTimeoutMs),
        ]);
        // Transaction-scoped, so it releases at COMMIT or ROLLBACK, and it
        // serializes writers in every process that shares this database.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `${LOCK_NAMESPACE}${key.connectorId}`,
        ]);
        const existing = await client.query<PayloadRow>(
          `SELECT payload_json FROM connector_observation_runs WHERE connector_id = $1 AND connector_instance_id = $2 AND run_id = $3 AND ${sql.existing.sql}`,
          [key.connectorId, key.connectorInstanceId, key.runId, sql.existing.param]
        );
        const [current] = existing.rows;
        if (current) {
          assertSamePayload(current.payload_json, payload);
          return;
        }
        // nextSequence is install-wide (per connector_id); no person filter.
        const sequence = await client.query<NextSequenceRow>(POSTGRES_NEXT_SEQUENCE_SQL, [
          connectorObservationSpellings(key.connectorId),
        ]);
        // INSERT ... SELECT ... WHERE <person_filter>; rejects when connection is outside scope.
        const inserted = await client.query(
          `INSERT INTO connector_observation_runs (connector_id, connector_instance_id, run_id, recorded_seq, record_version, recorded_at, payload_json) SELECT $1, $2, $3, $4, $5, $6, $7 WHERE ${sql.insert.sql}`,
          [
            key.connectorId,
            key.connectorInstanceId,
            key.runId,
            Number(sequence.rows[0]?.next_seq ?? 1),
            RECORD_VERSION,
            recordedAt,
            payload,
            sql.insert.param,
          ]
        );
        if ((inserted.rowCount ?? 0) === 0) {
          throw new ConnectorObservationStoreError(
            "record_invalid",
            "connector observation connection is outside the caller's scope"
          );
        }
        await client.query(
          `DELETE FROM connector_observation_runs WHERE connector_id = ANY($1::text[]) AND connector_instance_id = $4 AND (connector_id, recorded_seq) NOT IN (SELECT connector_id, recorded_seq FROM connector_observation_runs WHERE connector_id = ANY($2::text[]) AND connector_instance_id = $4 ORDER BY recorded_seq DESC, connector_id ASC LIMIT $3) AND ${sql.prune.sql}`,
          [
            connectorObservationSpellings(key.connectorId),
            connectorObservationSpellings(key.connectorId),
            CONNECTOR_OBSERVATION_RUNS_PER_CONNECTOR,
            key.connectorInstanceId,
            sql.prune.param,
          ]
        );
      });
    },
  };
}

/** How long one PostgreSQL write may wait for the writer lock or run, in milliseconds. */
export const CONNECTOR_OBSERVATION_WRITE_TIMEOUT_MS = 5000;

export interface ConnectorObservationRunStoreOptions {
  readonly writeTimeoutMs?: number;
}

export function createConnectorObservationRunStore(
  options: ConnectorObservationRunStoreOptions = {}
): ConnectorObservationRunStore {
  return isPostgresStorageBackend()
    ? createPostgresConnectorObservationRunStore(options.writeTimeoutMs ?? CONNECTOR_OBSERVATION_WRITE_TIMEOUT_MS)
    : createSqliteConnectorObservationRunStore();
}

let defaultStore: ConnectorObservationRunStore | null = null;
let defaultBackend: string | null = null;

/** Cached singleton keyed by storage backend, mirroring `getDefaultConnectorCoverageHorizonStore`. */
export function getDefaultConnectorObservationStore(): ConnectorObservationRunStore {
  const backend = getStorageBackendKind();
  if (!defaultStore || defaultBackend !== backend) {
    defaultStore = createConnectorObservationRunStore();
    defaultBackend = backend;
  }
  return defaultStore;
}

/** Test and reinitialization seam: drops the cached singleton so the next call rebinds to the active backend. */
export function resetDefaultConnectorObservationStoreCache(): void {
  defaultStore = null;
  defaultBackend = null;
}
