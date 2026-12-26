// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Retained-size read model — reference-only, owner-facing.
 *
 * Backs the bounded `_ref` retained-size reads at global, connection, and
 * stream grain. The active storage backend (SQLite default, Postgres when
 * PDPP_STORAGE_BACKEND=postgres) owns the projection rows, so a Postgres
 * deployment never serves stale SQLite projection rows as live truth.
 *
 * Spec: openspec/changes/add-retained-size-read-model/
 */

import { setTimeout as rest } from "node:timers/promises";

import type { PoolClient, QueryResultRow } from "pg";
import {
  boundedPostgresStatement,
  cancelOnNewConnection,
  deadlineBackstopMinMs,
  endedByDeadline,
  timeoutOriginOf,
} from "./bounded-pg-statement.ts";
import { getDb } from "./db.ts";
import {
  getPostgresPool,
  isPostgresStorageBackend,
  postgresQuery,
  withPostgresTransaction,
} from "./postgres-storage.ts";
import {
  type PersonScope,
  postgresPersonConnectionFilter,
  requirePersonScope,
  requireStorageScope,
  sqlitePersonConnectionFilter,
  type StorageScope,
  type SystemScope,
} from "./person-scope.ts";
import { jsonPathForTopLevelField } from "./record-filters.ts";

import { sqlAll } from "./stores/people-store.ts";
import type { ArchivedEntryFacts } from "@pdpp/display";
import { EMPTY_UNMEASURED_CONNECTION_SQL } from "./stores/retained-size-predicates.ts";

export {
  listPeopleRetainedBytes,
  listPersonRetainedBytes,
  readPeopleStorageSnapshot,
  readServerStorageFigures,
  readServerStoredBytes,
} from "./stores/people-store.ts";

type SqlValue = string | number | boolean | bigint | null | undefined;
type RetainedSizeScope = "connection" | "stream" | "record" | "blob";
type RetainedSizeMeasure =
  | "total_retained_bytes"
  | "current_record_json_bytes"
  | "record_history_json_bytes"
  | "blob_bytes"
  | "record_rejection_payload_bytes"
  | "record_count"
  | "record_history_count"
  | "blob_count"
  | "record_rejection_count";
type RetainedSizeNumericMeasure = Exclude<RetainedSizeMeasure, "total_retained_bytes">;
type ProjectionError = Error & { code?: string };

interface RetainedSizeRow {
  blob_id?: string | null;
  computed_at?: string | null;
  connector_id?: string | null;
  connector_instance_id?: string | null;
  dirty?: number | boolean | null;
  grain_key?: string | null;
  measure?: RetainedSizeMeasure | string | null;
  metadata_json?: string | Record<string, unknown> | null;
  rank?: number | string | null;
  record_family?: string | null;
  record_key?: string | null;
  scope?: RetainedSizeScope | string | null;
  stream?: string | null;
  [field: string]: SqlValue | Record<string, unknown>;
}

type RetainedSizeMeasures = Record<RetainedSizeNumericMeasure, number>;

interface RetainedSizeDelta {
  blobBytesDelta?: number | null;
  blobOwnedBytesDelta?: number | null;
  blobCountDelta?: number | null;
  connectorId?: string | null;
  connectorInstanceId?: string | null;
  currentRecordJsonBytesDelta?: number | null;
  recordCountDelta?: number | null;
  recordHistoryCountDelta?: number | null;
  recordHistoryJsonBytesDelta?: number | null;
  recordRejectionCountDelta?: number | null;
  recordRejectionPayloadBytesDelta?: number | null;
  stream?: string | null;
}

interface NormalizedRetainedSizeDelta {
  blob_bytes_delta: number;
  blob_owned_bytes_delta: number;
  blob_count_delta: number;
  connector_id: string | null;
  connector_instance_id: string | null;
  current_record_json_bytes_delta: number;
  record_count_delta: number;
  record_history_count_delta: number;
  record_history_json_bytes_delta: number;
  record_rejection_count_delta: number;
  record_rejection_payload_bytes_delta: number;
  stream: string | null;
}

interface ConnectionFilter {
  connectorInstanceId?: string | null | undefined;
}
interface StreamFilter extends ConnectionFilter {
  connectorId?: string | null | undefined;
  stream?: string | null | undefined;
}
interface RecordFamilyFilter extends ConnectionFilter {
  recordFamily?: string | null | undefined;
  stream?: string | null | undefined;
}
interface TopFilter {
  limit?: unknown;
  measure?: RetainedSizeMeasure | string;
  scope?: RetainedSizeScope | string;
}
interface OptionalFilterValues {
  [key: string]: string | null | undefined;
}
type SqlFilter = readonly [string, string];
interface Metadata {
  computed_at?: string | null;
  last_error: string | null;
  rebuild_status: string;
  stale_since: string | null;
  state: string;
}
interface StreamAggregate extends RetainedSizeMeasures {
  connector_id: string;
  connector_instance_id: string;
  stream: string;
}
interface ConnectionAggregate extends RetainedSizeMeasures {
  connector_id: string;
  connector_instance_id: string;
}
interface AggregateSourceRow extends RetainedSizeRow {
  connector_id: string;
  connector_instance_id: string;
  stream: string;
}
type DeltaField =
  | "blob_owned_bytes_delta"
  | "current_record_json_bytes_delta"
  | "record_history_json_bytes_delta"
  | "blob_bytes_delta"
  | "record_rejection_payload_bytes_delta"
  | "record_count_delta"
  | "record_history_count_delta"
  | "blob_count_delta"
  | "record_rejection_count_delta";

// Bound the top-N response. Bigger limits invite cardinality blow-ups and
// turn an owner introspection read into a corpus scan. 25 covers the
// useful "what's eating my dataset" question without becoming a query
// builder.
const MAX_TOP_LIMIT = 25;
const SQLITE_INSTANCE_ID_CHUNK_SIZE = 900;
const DEFAULT_TOP_LIMIT = 10;
const VALID_TOP_SCOPES = new Set<RetainedSizeScope>(["connection", "stream", "record", "blob"]);
const VALID_TOP_MEASURES = new Set<RetainedSizeMeasure>([
  "total_retained_bytes",
  "current_record_json_bytes",
  "record_history_json_bytes",
  "blob_bytes",
  "record_rejection_payload_bytes",
  "record_count",
  "record_history_count",
  "blob_count",
  "record_rejection_count",
]);
const RETAINED_SIZE_MEASURE_FIELDS: readonly RetainedSizeNumericMeasure[] = [
  "current_record_json_bytes",
  "record_history_json_bytes",
  "blob_bytes",
  "record_rejection_payload_bytes",
  "record_count",
  "record_history_count",
  "blob_count",
  "record_rejection_count",
];
const STREAM_FILTER_FIELDS: readonly (readonly [keyof StreamFilter, string])[] = [
  ["connectorInstanceId", "connector_instance_id"],
  ["connectorId", "connector_id"],
  ["stream", "stream"],
];
const RECORD_FAMILY_FILTER_FIELDS: readonly (readonly [keyof RecordFamilyFilter, string])[] = [
  ["connectorInstanceId", "connector_instance_id"],
  ["stream", "stream"],
  ["recordFamily", "record_family"],
];
const RETAINED_SIZE_DELTA_FIELDS: readonly (readonly [keyof RetainedSizeDelta, DeltaField])[] = [
  ["currentRecordJsonBytesDelta", "current_record_json_bytes_delta"],
  ["recordHistoryJsonBytesDelta", "record_history_json_bytes_delta"],
  ["blobBytesDelta", "blob_bytes_delta"],
  ["recordRejectionPayloadBytesDelta", "record_rejection_payload_bytes_delta"],
  ["recordCountDelta", "record_count_delta"],
  ["recordHistoryCountDelta", "record_history_count_delta"],
  ["blobCountDelta", "blob_count_delta"],
  ["recordRejectionCountDelta", "record_rejection_count_delta"],
  ["blobOwnedBytesDelta", "blob_owned_bytes_delta"],
];

/** SQL is written with `?` placeholders; PostgreSQL wants `$n`. */
function forPostgres(sql: string): string {
  let index = 0;
  return sql.replace(/\?/gu, () => `$${++index}`);
}

async function sqlRun(sql: string, params: readonly unknown[] = []): Promise<number> {
  if (isPostgresStorageBackend()) {
    return (await postgresQuery(forPostgres(sql), [...params])).rowCount ?? 0;
  }
  return getDb()
    .prepare(sql)
    .run(...params).changes;
}

function nowIso(): string {
  return new Date().toISOString();
}

function runSequentially<T>(
  items: readonly T[],
  action: (item: T, index: number) => void | Promise<void>
): Promise<void> {
  return items.reduce((previous, item, index) => previous.then(() => action(item, index)), Promise.resolve());
}

function sanitizeProjectionError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err || "unknown error");
  return message.replace(/[A-Za-z0-9+/=_-]{32,}/g, "[redacted]").slice(0, 240);
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function emptyMeasures(): RetainedSizeMeasures {
  return {
    blob_bytes: 0,
    blob_count: 0,
    current_record_json_bytes: 0,
    record_count: 0,
    record_history_count: 0,
    record_history_json_bytes: 0,
    record_rejection_count: 0,
    record_rejection_payload_bytes: 0,
  };
}

function numericMeasures(row: RetainedSizeRow): RetainedSizeMeasures {
  const measures = {} as RetainedSizeMeasures;
  for (const field of RETAINED_SIZE_MEASURE_FIELDS) {
    measures[field] = Number(row[field] || 0);
  }
  return measures;
}

function collectOptionalFilters(
  values: OptionalFilterValues,
  fields: readonly (readonly [string, string])[]
): SqlFilter[] {
  const filters: SqlFilter[] = [];
  for (const [inputName, columnName] of fields) {
    const value = values[inputName];
    if (value) {
      filters.push([columnName, value]);
    }
  }
  return filters;
}

function postgresWhereClause(filters: readonly SqlFilter[]): string {
  return filters.length ? `WHERE ${filters.map(([column], index) => `${column} = $${index + 1}`).join(" AND ")}` : "";
}

function sqliteWhereClause(filters: readonly SqlFilter[]): string {
  return filters.length ? ` WHERE ${filters.map(([column]) => `${column} = ?`).join(" AND ")}` : "";
}

function filterValues(filters: readonly SqlFilter[]): string[] {
  return filters.map(([, value]) => value);
}

function totalBytesFromMeasures(m: RetainedSizeMeasures): number {
  return (
    Number(m.current_record_json_bytes || 0) +
    Number(m.record_history_json_bytes || 0) +
    Number(m.blob_bytes || 0) +
    Number(m.record_rejection_payload_bytes || 0)
  );
}

function defaultMetadata(at: string): Metadata {
  return {
    last_error: null,
    rebuild_status: "idle",
    stale_since: at,
    state: "rebuilding",
  };
}

// ---------------------------------------------------------------------------
// Domain-local store
//
// One named, per-domain store with two dialect adapters selected ONCE via
// isPostgresStorageBackend(). Dialect SQL moves VERBATIM from the old inline
// branches. Adapters return RAW rows / perform writes; row-shaping
// (shapeConnectionRow, ...) and the best-effort try/catch
// wrappers on markers stay CALLER-SIDE.
// ---------------------------------------------------------------------------

function createRetainedSizePostgresStore() {
  return {
    async listConnectionRows({ connectorInstanceId }: ConnectionFilter = {}) {
      const params: string[] = [];
      let where = "";
      if (connectorInstanceId) {
        params.push(connectorInstanceId);
        where = `WHERE connector_instance_id = $${params.length}`;
      }
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id,
                current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                record_count, record_history_count, blob_count, record_rejection_count,
                dirty, computed_at
           FROM retained_size_connection
           ${where}
           ORDER BY connector_instance_id ASC`,
        params
      );
      return result.rows;
    },
    async listRecordFamilyRows({ connectorInstanceId, stream, recordFamily }: RecordFamilyFilter = {}) {
      const filters = collectOptionalFilters(
        { connectorInstanceId, recordFamily, stream },
        RECORD_FAMILY_FILTER_FIELDS
      );
      const params = filterValues(filters);
      const where = postgresWhereClause(filters);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, stream, record_family,
                current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                record_count, record_history_count, blob_count, record_rejection_count,
                dirty, computed_at
           FROM retained_size_record_family
           ${where}
           ORDER BY connector_instance_id ASC, stream ASC, record_family ASC`,
        params
      );
      return result.rows;
    },
    async listStreamRows({ connectorInstanceId, connectorId, stream }: StreamFilter = {}) {
      const filters = collectOptionalFilters({ connectorId, connectorInstanceId, stream }, STREAM_FILTER_FIELDS);
      const params = filterValues(filters);
      const where = postgresWhereClause(filters);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, stream,
                current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                record_count, record_history_count, blob_count, record_rejection_count,
                dirty, computed_at, bounds_dirty, earliest_ingested_at, latest_ingested_at
           FROM retained_size_stream
           ${where}
           ORDER BY connector_instance_id ASC, stream ASC`,
        params
      );
      return result.rows;
    },
    async listTopRows({ scope, measure, limit }: Required<Pick<TopFilter, "scope" | "measure">> & { limit: number }) {
      const result = await postgresQuery(
        `SELECT scope, measure, rank, grain_key,
                connector_instance_id, connector_id, stream, record_key, blob_id,
                current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                total_retained_bytes, record_count, record_history_count, blob_count, record_rejection_count,
                dirty, computed_at, metadata_json
           FROM retained_size_top_rows
          WHERE scope = $1 AND measure = $2
          ORDER BY rank ASC
          LIMIT $3`,
        [scope, measure, limit]
      );
      return result.rows;
    },
    async markConnectionRowsDirty({ connectorInstanceId }: { connectorInstanceId: string }) {
      await withPostgresTransaction(async (client: PoolClient) => {
        await lockConnectionRowPostgres(client, connectorInstanceId);
        await client.query("UPDATE retained_size_stream SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = $1", [
          connectorInstanceId,
        ]);
        await client.query("UPDATE retained_size_connection SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = $1", [
          connectorInstanceId,
        ]);
      });
    },
    async markStreamRowsDirty({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) {
      await withPostgresTransaction(async (client: PoolClient) => {
        await lockConnectionRowPostgres(client, connectorInstanceId);
        await client.query(
          "UPDATE retained_size_stream SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = $1 AND stream = $2",
          [connectorInstanceId, stream]
        );
        await client.query("UPDATE retained_size_connection SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = $1", [
          connectorInstanceId,
        ]);
      });
    },
  };
}

function createRetainedSizeSqliteStore() {
  return {
    listConnectionRows({ connectorInstanceId }: ConnectionFilter = {}) {
      const db = getDb();
      return connectorInstanceId
        ? db
            .prepare(
              `SELECT connector_instance_id, connector_id,
                    current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                    record_count, record_history_count, blob_count, record_rejection_count,
                    dirty, computed_at
               FROM retained_size_connection
              WHERE connector_instance_id = ?
              ORDER BY connector_instance_id ASC`
            )
            .all(connectorInstanceId)
        : db
            .prepare(
              `SELECT connector_instance_id, connector_id,
                    current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                    record_count, record_history_count, blob_count, record_rejection_count,
                    dirty, computed_at
               FROM retained_size_connection
              ORDER BY connector_instance_id ASC`
            )
            .all();
    },
    listRecordFamilyRows({ connectorInstanceId, stream, recordFamily }: RecordFamilyFilter = {}) {
      const db = getDb();
      let sql = `SELECT connector_instance_id, connector_id, stream, record_family,
                        current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                        record_count, record_history_count, blob_count, record_rejection_count,
                        dirty, computed_at
                   FROM retained_size_record_family`;
      const filters = collectOptionalFilters(
        { connectorInstanceId, recordFamily, stream },
        RECORD_FAMILY_FILTER_FIELDS
      );
      const params = filterValues(filters);
      sql += sqliteWhereClause(filters);
      sql += " ORDER BY connector_instance_id ASC, stream ASC, record_family ASC";
      return db.prepare(sql).all(...params);
    },
    listStreamRows({ connectorInstanceId, connectorId, stream }: StreamFilter = {}) {
      const db = getDb();
      let sql = `SELECT connector_instance_id, connector_id, stream,
                        current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                        record_count, record_history_count, blob_count, record_rejection_count,
                        dirty, computed_at, bounds_dirty, earliest_ingested_at, latest_ingested_at
                 FROM retained_size_stream`;
      const filters = collectOptionalFilters({ connectorId, connectorInstanceId, stream }, STREAM_FILTER_FIELDS);
      const params = filterValues(filters);
      sql += sqliteWhereClause(filters);
      sql += " ORDER BY connector_instance_id ASC, stream ASC";
      return db.prepare(sql).all(...params);
    },
    listTopRows({ scope, measure, limit }: Required<Pick<TopFilter, "scope" | "measure">> & { limit: number }) {
      return getDb()
        .prepare(
          `SELECT scope, measure, rank, grain_key,
                  connector_instance_id, connector_id, stream, record_key, blob_id,
                  current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                  total_retained_bytes, record_count, record_history_count, blob_count, record_rejection_count,
                  dirty, computed_at, metadata_json
             FROM retained_size_top_rows
            WHERE scope = ? AND measure = ?
            ORDER BY rank ASC
            LIMIT ?`
        )
        .all(scope, measure, limit);
    },
    markConnectionRowsDirty({ connectorInstanceId }: { connectorInstanceId: string }) {
      getDb()
        .prepare("UPDATE retained_size_stream SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = ?")
        .run(connectorInstanceId);
      getDb()
        .prepare("UPDATE retained_size_connection SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = ?")
        .run(connectorInstanceId);
    },
    markStreamRowsDirty({ connectorInstanceId, stream }: { connectorInstanceId: string; stream: string }) {
      getDb()
        .prepare("UPDATE retained_size_stream SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = ? AND stream = ?")
        .run(connectorInstanceId, stream);
      getDb()
        .prepare("UPDATE retained_size_connection SET dirty = 1, generation = generation + 1 WHERE connector_instance_id = ?")
        .run(connectorInstanceId);
    },
  };
}

function getRetainedSizeStore() {
  return isPostgresStorageBackend() ? createRetainedSizePostgresStore() : createRetainedSizeSqliteStore();
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The size of one connection, as People sees it. `measured_at` / `measured_bytes` / `measured_generation` hold the
 * last full measurement; `generation` moves on every write and every publish; `retained_size_epoch` moves on every
 * full rebuild, which replaces rows and so restarts their generations.
 *
 *  state             what People shows                 how a connection gets there
 *  unmeasured        no size for the person            no measured_at (never measured, or measured before this column existed)
 *  measuring         the last measurement, or none     a refresh pass has read the figures and has not published yet
 *  measured-current  measured_bytes                    measured_generation = generation and no stream dirty
 *  measured-stale    the last measured_bytes           a write moved generation, or a stream or the row is dirty
 *  rebuilding        the last measured_bytes           the rebuild's transaction is open; its commit replaces the rows
 *  publish-lost      the last measured_bytes           a pass's guarded UPDATE missed: a write, a stream refresh or a rebuild
 *                                                      landed between its read and its publish; the row is unchanged
 *
 *  event               unmeasured             measuring               measured-current   measured-stale          publish-lost
 *  write               stays                  publish will miss       -> stale           stays                   stays
 *  refresh pass        -> measuring           publishes -> current    -> measuring       -> measuring            retried by the next pass
 *  bounded reconcile   one step, same job     residual reported until the row is current  --                      residual = 1, caller asks again
 *  rebuild             -> current (measured)  the pass's publish misses -> current        -> current              --
 *  publish race lost   --                     -> publish-lost, residual 1                 --                      --
 *  retry               --                     --                      --                 --                      -> measuring, then current
 *
 * A person shows a size only when every one of their connections is past `unmeasured`.
 */

/**
 * A connection a refresh pass still has to visit: dirty, or seeded and either never measured or written since its
 * measurement. A write that only adds or drops an attachment moves `generation` and sets no dirty flag, so the
 * generation check is what brings it to a pass. The reconcile's selection, its pending-work probe and the page's
 * "behind" (which starts the automatic refresh) all use this one predicate.
 */
const CONNECTION_NEEDS_PASS_SQL =
  "(dirty <> 0 OR (initialised <> 0 AND (measured_at IS NULL OR measured_generation <> generation)))";

/** Bump the install's rebuild epoch; a rebuild runs this first, in its own transaction. */
const BUMP_EPOCH_SQL =
  "INSERT INTO retained_size_epoch(id, epoch) VALUES(1, 1) ON CONFLICT (id) DO UPDATE SET epoch = retained_size_epoch.epoch + 1";
const EPOCH_IS_SQL = "COALESCE((SELECT epoch FROM retained_size_epoch WHERE id = 1), 0) = ?";

async function readEpoch(db: RefreshSql): Promise<number> {
  const [row] = await db.all<{ epoch: number | string }>("SELECT epoch FROM retained_size_epoch WHERE id = 1");
  return Number(row?.epoch ?? 0);
}

/**
 * A measurement writes a zero row for each owned connection that holds nothing, so People can tell "measured zero"
 * from "never measured". That marker is not a connection to list or rank in the size and top views. A connection that
 * still owns blob bytes (a second connection may keep them bound) holds something, so it is not a marker.
 *
 * Two attributions of a blob, both intended: People counts a blob against the connection it is bound to (measured_bytes
 * includes bound blob bytes), while Storage counts it against the connection that stored it (blob_owned_bytes). A
 * connection that owns a blob only another connection binds is therefore listed under Storage, at zero in People.
 */
const EMPTY_MEASURED_CONNECTION_SQL =
  "(dirty = 0 AND measured_bytes = 0 AND record_count = 0 AND record_history_count = 0 AND blob_count = 0 AND record_rejection_count = 0 AND blob_owned_bytes = 0)";

function ownerConnectionsSql(binding: string): string {
  return `SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ${binding}`;
}

async function personalProjectionRows(
  table: "retained_size_connection" | "retained_size_stream",
  scope: PersonScope,
  filters: readonly SqlFilter[] = []
): Promise<RetainedSizeRow[]> {
  const { personId } = requirePersonScope(scope);
  const postgres = isPostgresStorageBackend();
  const owner = ownerConnectionsSql(postgres ? "$1" : "?");
  const where = filters.map(([column], index) => `AND ${column} = ${postgres ? `$${index + 2}` : "?"}`).join(" ");
  const hideMarker = table === "retained_size_connection" ? ` AND NOT ${EMPTY_MEASURED_CONNECTION_SQL}` : "";
  const sql = `SELECT * FROM ${table} WHERE connector_instance_id IN (${owner}) ${where}${hideMarker}`;
  const parameters = [personId, ...filterValues(filters)];
  if (postgres) {
    return (await postgresQuery<RetainedSizeRow>(sql, parameters)).rows;
  }
  return getDb().prepare(sql).all(...parameters) as RetainedSizeRow[];
}

export async function listPersonalRetainedSizeConnections(scope: PersonScope, filters: ConnectionFilter = {}) {
  const conditions: SqlFilter[] = filters.connectorInstanceId ? [["connector_instance_id", filters.connectorInstanceId]] : [];
  return (await personalProjectionRows("retained_size_connection", scope, conditions)).map(shapeConnectionRow);
}

export async function listPersonalRetainedSizeStreams(scope: PersonScope, filters: StreamFilter = {}) {
  const conditions = collectOptionalFilters({ ...filters }, STREAM_FILTER_FIELDS);
  return (await personalProjectionRows("retained_size_stream", scope, conditions)).map(shapeStreamRow);
}

export async function getPersonalRetainedSize(scope: PersonScope) {
  const rows = await personalProjectionRows("retained_size_connection", scope);
  const computedAt = rows.reduce<string | null>(
    (latest, row) => row.computed_at && (latest === null || row.computed_at > latest) ? row.computed_at : latest,
    null
  );
  const dirty = rows.some(isDirtyRow);
  const measures = aggregateMeasureRows(rows.map(numericMeasures));
  // Storage used is what the disk holds: every blob the person stored, once, however many records bind it.
  measures.blob_bytes = rows.reduce((sum, row) => sum + Number(row.blob_owned_bytes || 0), 0);
  return shapeTotalsRow({
    ...measures,
    computed_at: computedAt,
    dirty: dirty ? 1 : 0,
    metadata_json: { last_error: null, rebuild_status: "idle", stale_since: null, state: dirty ? "stale" : "fresh" },
  });
}

export async function rebuildPersonalRetainedSize(scope: PersonScope) {
  const { personId: subjectId } = requirePersonScope(scope);
  if (isPostgresStorageBackend()) {
    await rebuildPostgres(subjectId);
  } else {
    rebuildSqlite(subjectId);
  }
  return getPersonalRetainedSize(scope);
}

function shapeTotalsRow(row: RetainedSizeRow) {
  const measures = numericMeasures(row);
  const metadata = parseMetadata(row.metadata_json) || defaultMetadata(row.computed_at || nowIso());
  return {
    grain: "global",
    ...measures,
    computed_at: row.computed_at || null,
    dirty: Number(row.dirty || 0) !== 0,
    metadata: { ...metadata, computed_at: row.computed_at || metadata.computed_at || null },
    total_retained_bytes: totalBytesFromMeasures(measures),
  };
}

function parseMetadata(value: string | Record<string, unknown> | null | undefined): Metadata | null {
  if (!value) {
    return null;
  }
  if (typeof value === "object") {
    return value as unknown as Metadata;
  }
  return parseJson<Metadata | null>(String(value), null);
}

export async function listRetainedSizeConnections({ connectorInstanceId }: ConnectionFilter = {}) {
  const rows = await getRetainedSizeStore().listConnectionRows({ connectorInstanceId });
  return (rows as RetainedSizeRow[]).map(shapeConnectionRow);
}

/** Page-scoped retained connection facts, keyed only by exact instance id. */
export async function listRetainedSizeConnectionsByInstanceIds(scope: PersonScope, connectorInstanceIds: readonly string[]) {
  requirePersonScope(scope);
  const ids = [...new Set(connectorInstanceIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) {
    return new Map<string, ReturnType<typeof shapeConnectionRow>>();
  }
  const rows: RetainedSizeRow[] = [];
  if (isPostgresStorageBackend()) {
    const owner = postgresPersonConnectionFilter(scope, 2);
    const result = await postgresQuery<RetainedSizeRow>(
      `SELECT connector_instance_id, connector_id,
              current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
              record_count, record_history_count, blob_count, record_rejection_count, dirty, computed_at
         FROM retained_size_connection
        WHERE connector_instance_id = ANY($1::text[]) AND ${owner.sql}
        ORDER BY connector_instance_id ASC`,
      [ids, owner.param]
    );
    rows.push(...result.rows);
  } else {
    const owner = sqlitePersonConnectionFilter(scope);
    for (let start = 0; start < ids.length; start += SQLITE_INSTANCE_ID_CHUNK_SIZE) {
      const chunk = ids.slice(start, start + SQLITE_INSTANCE_ID_CHUNK_SIZE);
      rows.push(
        ...(getDb()
          .prepare(
            `SELECT connector_instance_id, connector_id,
                    current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                    record_count, record_history_count, blob_count, record_rejection_count, dirty, computed_at
               FROM retained_size_connection
              WHERE connector_instance_id IN (${chunk.map(() => "?").join(", ")}) AND ${owner.sql}
              ORDER BY connector_instance_id ASC`
          )
          .all(...chunk, ...owner.binds) as RetainedSizeRow[])
      );
    }
  }
  return new Map(
    rows.map((row) => {
      const shaped = shapeConnectionRow(row);
      return [String(shaped.connector_instance_id), shaped] as const;
    })
  );
}

function shapeConnectionRow(row: RetainedSizeRow) {
  const measures = numericMeasures(row);
  return {
    connector_id: row.connector_id,
    connector_instance_id: row.connector_instance_id,
    grain: "connection",
    ...measures,
    computed_at: row.computed_at || null,
    dirty: Number(row.dirty || 0) !== 0,
    total_retained_bytes: totalBytesFromMeasures(measures),
  };
}

export async function listRetainedSizeStreams({ connectorInstanceId, connectorId, stream }: StreamFilter = {}) {
  const rows = await getRetainedSizeStore().listStreamRows({ connectorId, connectorInstanceId, stream });
  return (rows as RetainedSizeRow[]).map(shapeStreamRow);
}

/**
 * Which of a connection's offered streams are known to hold no copied records.
 *
 * Known means the connection's counts were read and are current: its connection row exists and is not being
 * recounted. Then a stream with no row holds nothing, and a stream row that is current and counts zero holds nothing.
 * Without a current connection row, or for a stream whose own row is being recounted, the count is unread, so the
 * stream is left out: an unread count never reads as zero.
 */
export async function listKnownEmptyStreams({
  connectorInstanceId,
  streamNames,
}: {
  connectorInstanceId: string | null;
  streamNames: readonly string[];
}): Promise<string[]> {
  if (!connectorInstanceId) {
    return [];
  }
  const [connection] = await listRetainedSizeConnections({ connectorInstanceId });
  if (!connection || connection.dirty || !connection.computed_at) {
    return [];
  }
  const rows = await listRetainedSizeStreams({ connectorInstanceId });
  const byName = new Map(rows.map((row) => [String(row.stream), row]));
  return streamNames.filter((name) => {
    const row = byName.get(name);
    return row ? !row.dirty && Number(row.record_count) === 0 : true;
  });
}

/**
 * Dual-backend row fetch for the stream grain, keyed by exact instance id
 * (same shape as listRetainedSizeConnectionsByInstanceIds's fetch, one
 * column wider). Callers own id dedup, the empty guard, and grouping.
 */
async function fetchRetainedSizeStreamRowsByInstanceIds(scope: PersonScope, ids: readonly string[]): Promise<RetainedSizeRow[]> {
  if (isPostgresStorageBackend()) {
    const owner = postgresPersonConnectionFilter(scope, 2);
    const result = await postgresQuery<RetainedSizeRow>(
      `SELECT connector_instance_id, connector_id, stream,
              current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
              record_count, record_history_count, blob_count, record_rejection_count, dirty, computed_at
         FROM retained_size_stream
        WHERE connector_instance_id = ANY($1::text[]) AND ${owner.sql}
        ORDER BY connector_instance_id ASC, stream ASC`,
      [ids, owner.param]
    );
    return result.rows;
  }
  const owner = sqlitePersonConnectionFilter(scope);
  const rows: RetainedSizeRow[] = [];
  for (let start = 0; start < ids.length; start += SQLITE_INSTANCE_ID_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + SQLITE_INSTANCE_ID_CHUNK_SIZE);
    rows.push(
      ...(getDb()
        .prepare(
          `SELECT connector_instance_id, connector_id, stream,
                  current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
                  record_count, record_history_count, blob_count, record_rejection_count, dirty, computed_at
             FROM retained_size_stream
            WHERE connector_instance_id IN (${chunk.map(() => "?").join(", ")}) AND ${owner.sql}
            ORDER BY connector_instance_id ASC, stream ASC`
        )
        .all(...chunk, ...owner.binds) as RetainedSizeRow[])
    );
  }
  return rows;
}

/** Page-scoped retained stream facts, grouped by exact instance id. */
export async function listRetainedSizeStreamsByInstanceIds(scope: PersonScope, connectorInstanceIds: readonly string[]) {
  requirePersonScope(scope);
  const ids = [...new Set(connectorInstanceIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) {
    return new Map<string, ReturnType<typeof shapeStreamRow>[]>();
  }
  const rows = await fetchRetainedSizeStreamRowsByInstanceIds(scope, ids);
  const result = new Map<string, ReturnType<typeof shapeStreamRow>[]>();
  for (const row of rows) {
    const shaped = shapeStreamRow(row);
    const id = String(shaped.connector_instance_id);
    const values = result.get(id) ?? [];
    values.push(shaped);
    result.set(id, values);
  }
  return result;
}

export async function listRetainedSizeRecordFamilies({
  connectorInstanceId,
  stream,
  recordFamily,
}: RecordFamilyFilter = {}) {
  const rows = await getRetainedSizeStore().listRecordFamilyRows({
    connectorInstanceId,
    recordFamily,
    stream,
  });
  return (rows as RetainedSizeRow[]).map(shapeRecordFamilyRow);
}

function shapeStreamRow(row: RetainedSizeRow) {
  const measures = numericMeasures(row);
  return {
    connector_id: row.connector_id,
    connector_instance_id: row.connector_instance_id,
    grain: "stream",
    stream: row.stream,
    ...measures,
    computed_at: row.computed_at || null,
    dirty: Number(row.dirty || 0) !== 0,
    total_retained_bytes: totalBytesFromMeasures(measures),
  };
}

function shapeRecordFamilyRow(row: RetainedSizeRow) {
  const stream = shapeStreamRow(row);
  return {
    ...stream,
    grain: "record_family",
    record_family: row.record_family,
  };
}

export function clampTopLimit(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TOP_LIMIT;
  }
  return Math.min(MAX_TOP_LIMIT, Math.max(1, Math.floor(parsed)));
}

export function isValidTopScope(value: unknown): value is RetainedSizeScope {
  return typeof value === "string" && VALID_TOP_SCOPES.has(value as RetainedSizeScope);
}

export function isValidTopMeasure(value: unknown): value is RetainedSizeMeasure {
  return typeof value === "string" && VALID_TOP_MEASURES.has(value as RetainedSizeMeasure);
}

export async function listRetainedSizeTop({ scope, measure, limit }: TopFilter = {}) {
  if (!isValidTopScope(scope)) {
    const err: ProjectionError = new Error(`unsupported retained-size top-N scope '${scope}'`);
    err.code = "invalid_request";
    throw err;
  }
  if (!isValidTopMeasure(measure)) {
    const err: ProjectionError = new Error(`unsupported retained-size top-N measure '${measure}'`);
    err.code = "invalid_request";
    throw err;
  }
  const effectiveLimit = clampTopLimit(limit);

  const rows = await getRetainedSizeStore().listTopRows({
    limit: effectiveLimit,
    measure,
    scope,
  });
  return (rows as RetainedSizeRow[]).map(shapeTopRow);
}

export async function listPersonalRetainedSizeTop(person: PersonScope, { scope, measure, limit }: TopFilter) {
  const { personId } = requirePersonScope(person);
  if (!(isValidTopScope(scope) && isValidTopMeasure(measure))) {
    throw Object.assign(new Error("Unsupported retained-size scope or measure"), { code: "invalid_request" });
  }
  const postgres = isPostgresStorageBackend();
  const owner = ownerConnectionsSql(postgres ? "$1" : "?");
  const deleted = postgres ? "FALSE" : "0";
  const size = (value: string) => postgres ? `octet_length(${value}::text)` : `length(CAST(${value} AS BLOB))`;
  const base = {
    blob: `SELECT b.connector_instance_id, b.connector_id, b.stream, b.record_key, b.blob_id,
                  0 AS current_record_json_bytes, 0 AS record_history_json_bytes,
                  blobs.size_bytes AS blob_bytes, 0 AS record_rejection_payload_bytes,
                  0 AS record_count, 0 AS record_history_count, 1 AS blob_count, 0 AS record_rejection_count,
                  NULL AS computed_at, 0 AS dirty
             FROM blob_bindings b JOIN blobs ON blobs.blob_id = b.blob_id
            WHERE b.connector_instance_id IN (SELECT connector_instance_id FROM owner_connections)`,
    connection: `SELECT *, NULL AS stream, NULL AS record_key, NULL AS blob_id
                   FROM retained_size_connection
                  WHERE connector_instance_id IN (SELECT connector_instance_id FROM owner_connections)
                    AND NOT ${EMPTY_MEASURED_CONNECTION_SQL}`,
    record: `SELECT connector_instance_id, MAX(connector_id) AS connector_id, stream, record_key, NULL AS blob_id,
                    SUM(current_record_json_bytes) AS current_record_json_bytes,
                    SUM(record_history_json_bytes) AS record_history_json_bytes,
                    SUM(blob_bytes) AS blob_bytes, 0 AS record_rejection_payload_bytes,
                    SUM(record_count) AS record_count, SUM(record_history_count) AS record_history_count,
                    SUM(blob_count) AS blob_count, 0 AS record_rejection_count, NULL AS computed_at, 0 AS dirty
               FROM (
                 SELECT connector_instance_id, connector_id, stream, record_key,
                        ${size("record_json")} AS current_record_json_bytes, 0 AS record_history_json_bytes,
                        0 AS blob_bytes, 1 AS record_count, 0 AS record_history_count, 0 AS blob_count
                   FROM records WHERE deleted = ${deleted}
                    AND connector_instance_id IN (SELECT connector_instance_id FROM owner_connections)
                 UNION ALL
                 SELECT connector_instance_id, connector_id, stream, record_key,
                        0, COALESCE(${size("record_json")}, 0), 0, 0, 1, 0
                   FROM record_changes
                  WHERE connector_instance_id IN (SELECT connector_instance_id FROM owner_connections)
                 UNION ALL
                 SELECT b.connector_instance_id, b.connector_id, b.stream, b.record_key,
                        0, 0, blobs.size_bytes, 0, 0, 1
                   FROM blob_bindings b JOIN blobs ON blobs.blob_id = b.blob_id
                  WHERE b.connector_instance_id IN (SELECT connector_instance_id FROM owner_connections)
               ) AS facts
              GROUP BY connector_instance_id, stream, record_key`,
    stream: `SELECT *, NULL AS record_key, NULL AS blob_id FROM retained_size_stream
              WHERE connector_instance_id IN (SELECT connector_instance_id FROM owner_connections)`,
  };
  const sql = `WITH owner_connections AS (${owner}), candidates AS (${base[scope]})
    SELECT *, current_record_json_bytes + record_history_json_bytes + blob_bytes +
              record_rejection_payload_bytes AS total_retained_bytes
      FROM candidates
     ORDER BY ${measure} DESC, connector_instance_id, stream, record_key, blob_id
     LIMIT ${postgres ? "$2" : "?"}`;
  const take = clampTopLimit(limit);
  const rows = postgres
    ? (await postgresQuery<RetainedSizeRow>(sql, [personId, take])).rows
    : getDb().prepare(sql).all(personId, take) as RetainedSizeRow[];
  return rows.map((row, index) => shapeTopRow({
    ...row,
    grain_key: [row.connector_instance_id, row.stream, row.record_key, row.blob_id].filter(Boolean).join("\n"),
    measure,
    rank: index + 1,
    scope,
  }));
}

function shapeTopRow(row: RetainedSizeRow) {
  const measures = numericMeasures(row);
  const leadingFields = {
    grain: row.scope,
    grain_key: row.grain_key,
    measure: row.measure,
    rank: Number(row.rank || 0),
    scope: row.scope,
  };
  return {
    ...leadingFields,
    ...topRowIdentity(row),
    ...measures,
    computed_at: row.computed_at || null,
    dirty: isDirtyRow(row),
    metadata: parsedMetadataOrNull(row.metadata_json),
    total_retained_bytes: retainedTotalBytes(row, measures),
  };
}

function retainedTotalBytes(row: RetainedSizeRow, measures: RetainedSizeMeasures): number {
  return Number(row.total_retained_bytes || totalBytesFromMeasures(measures));
}

function isDirtyRow(row: RetainedSizeRow): boolean {
  return Number(row.dirty || 0) !== 0;
}

function parsedMetadataOrNull(value: string | Record<string, unknown> | null | undefined): Metadata | null {
  return parseMetadata(value) || null;
}

// ---------------------------------------------------------------------------
// Incremental maintenance
// ---------------------------------------------------------------------------

/**
 * Apply a record-write delta. Called from the durable record ingest path
 * AFTER the canonical row is committed. Failures must NOT propagate back —
 * they mark the projection dirty so a subsequent rebuild/reconcile pass
 * repairs it. Same contract as applyDatasetSummaryRecordDelta.
 */
export async function applyRetainedSizeRecordDelta(delta: RetainedSizeDelta): Promise<void> {
  try {
    if (isPostgresStorageBackend()) {
      await applyRecordDeltaPostgres(delta);
      return;
    }
    applyRecordDeltaSqlite(delta);
  } catch (err) {
    await markDeltaRowsDirty(delta);
  }
}

/**
 * Apply a blob-write delta. Counts and bytes are attributed to the
 * (connector_instance_id, connector_id, stream) grain captured at blob
 * insert/binding time. Same dirty-on-failure contract as record deltas.
 */
/**
 * Add a size delta inside the transaction that makes the write it describes, so the two commit or roll back
 * together and no size is counted twice or lost between them. Only the delta runs under a savepoint. If it fails,
 * it alone is undone and the stream and connection are marked for a refresh in this same transaction, outside the
 * savepoint, so the mark commits with the write. If the mark cannot be written either, this throws and the write
 * fails: a write is never committed without its size or a mark that says the size is missing.
 * PostgreSQL only; SQLite deltas already run inside the write's own synchronous transaction.
 */
export async function applyRetainedSizeDeltaWithin(client: PoolClient, delta: RetainedSizeDelta): Promise<void> {
  try {
    await client.query("SAVEPOINT retained_size_delta");
    const computedAt = nowIso();
    await upsertStreamRowPostgres(client, delta, computedAt);
    await upsertConnectionRowPostgres(client, delta, computedAt);
    await client.query("RELEASE SAVEPOINT retained_size_delta");
    return;
  } catch {
    // A failed rollback leaves the transaction aborted, so the next statement throws and the write fails too.
    // ROLLBACK TO keeps the savepoint; releasing it stops repeated failures in one transaction from stacking.
    await client.query("ROLLBACK TO SAVEPOINT retained_size_delta");
    await client.query("RELEASE SAVEPOINT retained_size_delta");
  }
  await markDeltaRowsDirtyWithin(client, delta);
}

/**
 * Mark the rows a failed delta would have changed, creating them if they are missing. Runs in the caller's transaction.
 * A delta with no stream (a stored-by change, such as a reclaimed file's debit) marks only its connection.
 */
async function markDeltaRowsDirtyWithin(client: PoolClient, delta: RetainedSizeDelta): Promise<void> {
  const { connector_id: connectorId, connector_instance_id: id, stream } = normalizedDelta(delta);
  if (!(id && connectorId)) {
    return;
  }
  const computedAt = nowIso();
  if (stream) {
    await client.query(
      `INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty, bounds_dirty, computed_at)
       SELECT $1, $2, $3, 1, 1, $4
        WHERE NOT EXISTS (SELECT 1 FROM connector_instances ci WHERE ci.connector_instance_id = $1 AND ci.owner_subject_id IS NULL)
       ON CONFLICT (connector_instance_id, stream) DO UPDATE SET
         dirty = 1, bounds_dirty = 1, generation = retained_size_stream.generation + 1`,
      [id, connectorId, stream, computedAt]
    );
  }
  await client.query(
    `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, computed_at)
     SELECT $1, $2, 1, $3
      WHERE NOT EXISTS (SELECT 1 FROM connector_instances ci WHERE ci.connector_instance_id = $1 AND ci.owner_subject_id IS NULL)
     ON CONFLICT (connector_instance_id) DO UPDATE SET
       dirty = 1, generation = retained_size_connection.generation + 1`,
    [id, connectorId, computedAt]
  );
}

/** Top rows are ordered across every connection, so a write anywhere makes them stale. Best effort. */
export async function markRetainedSizeTopRowsStale(reason: string): Promise<void> {
  try {
    if (isPostgresStorageBackend()) {
      await withPostgresTransaction((client: PoolClient) => markTopRowsDirtyPostgres(client, reason));
    }
  } catch {
    // Best-effort marker; rebuild will repair.
  }
}

export async function applyRetainedSizeBlobDelta(delta: RetainedSizeDelta): Promise<void> {
  try {
    if (isPostgresStorageBackend()) {
      await applyBlobDeltaPostgres(delta);
      return;
    }
    applyBlobDeltaSqlite(delta);
  } catch (err) {
    await markDeltaRowsDirty(delta);
  }
}

export async function applyRetainedSizeRecordRejectionDelta(delta: RetainedSizeDelta): Promise<void> {
  try {
    if (isPostgresStorageBackend()) {
      await applyRecordRejectionDeltaPostgres(delta);
      return;
    }
    applyRecordRejectionDeltaSqlite(delta);
  } catch (err) {
    await markDeltaRowsDirty(delta);
  }
}

function applyRecordRejectionDeltaSqlite(delta: RetainedSizeDelta): void {
  const computedAt = nowIso();
  getDb().transaction(() => {
    upsertStreamRowSqlite(delta, computedAt);
    upsertConnectionRowSqlite(delta, computedAt);
    markTopRowsDirtySqlite(getDb(), "record rejection delta changed retained-size ordering", computedAt);
  })();
}

const LOCK_CONNECTION_ROW_SQL =
  "SELECT 1 FROM connector_instances WHERE connector_instance_id = $1 FOR NO KEY UPDATE";

/**
 * Take the connection's own row before any size row of it. A save holds that row from its first statement and then
 * writes the size rows; a size row's trigger (`source_revision`) wants the connection's row. A writer that starts
 * with a size row can therefore wait for a save that waits for it, and PostgreSQL ends one of the two. With this
 * row first, all writers of one connection's rows queue at the same place. No row to lock is fine: then the trigger
 * has none to touch either.
 */
export async function lockConnectionRowPostgres(client: Pick<PoolClient, "query">, connectorInstanceId: unknown): Promise<void> {
  await client.query(LOCK_CONNECTION_ROW_SQL, [connectorInstanceId]);
}

async function applyRecordRejectionDeltaPostgres(delta: RetainedSizeDelta): Promise<void> {
  const computedAt = nowIso();
  await withPostgresTransaction(async (client: PoolClient) => {
    await lockConnectionRowPostgres(client, delta.connectorInstanceId);
    await upsertStreamRowPostgres(client, delta, computedAt);
    await upsertConnectionRowPostgres(client, delta, computedAt);
    await markTopRowsDirtyPostgres(client, "record rejection delta changed retained-size ordering", computedAt);
  });
}

function applyRecordDeltaSqlite(delta: RetainedSizeDelta): void {
  const db = getDb();
  const computedAt = nowIso();
  db.transaction(() => {
    upsertStreamRowSqlite(delta, computedAt);
    upsertConnectionRowSqlite(delta, computedAt);
    markTopRowsDirtySqlite(db, "record delta changed retained-size ordering", computedAt);
  })();
}

async function applyRecordDeltaPostgres(delta: RetainedSizeDelta): Promise<void> {
  const computedAt = nowIso();
  await withPostgresTransaction(async (client: PoolClient) => {
    await lockConnectionRowPostgres(client, delta.connectorInstanceId);
    await upsertStreamRowPostgres(client, delta, computedAt);
    await upsertConnectionRowPostgres(client, delta, computedAt);
    await markTopRowsDirtyPostgres(client, "record delta changed retained-size ordering", computedAt);
  });
}

function applyBlobDeltaSqlite(delta: RetainedSizeDelta): void {
  const db = getDb();
  const computedAt = nowIso();
  db.transaction(() => {
    upsertStreamRowSqlite(delta, computedAt);
    upsertConnectionRowSqlite(delta, computedAt);
    markTopRowsDirtySqlite(db, "blob delta changed retained-size ordering", computedAt);
  })();
}

async function applyBlobDeltaPostgres(delta: RetainedSizeDelta): Promise<void> {
  const computedAt = nowIso();
  await withPostgresTransaction(async (client: PoolClient) => {
    await lockConnectionRowPostgres(client, delta.connectorInstanceId);
    await upsertStreamRowPostgres(client, delta, computedAt);
    await upsertConnectionRowPostgres(client, delta, computedAt);
    await markTopRowsDirtyPostgres(client, "blob delta changed retained-size ordering", computedAt);
  });
}

function normalizedDelta(delta: RetainedSizeDelta): NormalizedRetainedSizeDelta {
  const normalized: NormalizedRetainedSizeDelta = {
    blob_bytes_delta: 0,
    blob_owned_bytes_delta: 0,
    blob_count_delta: 0,
    connector_id: delta.connectorId || null,
    connector_instance_id: delta.connectorInstanceId || null,
    current_record_json_bytes_delta: 0,
    record_count_delta: 0,
    record_history_count_delta: 0,
    record_history_json_bytes_delta: 0,
    record_rejection_count_delta: 0,
    record_rejection_payload_bytes_delta: 0,
    stream: delta.stream || null,
  };
  for (const [inputName, fieldName] of RETAINED_SIZE_DELTA_FIELDS) {
    normalized[fieldName] = Number(delta[inputName] || 0);
  }
  return normalized;
}

const MEASURE_DELTA_COLUMNS: readonly (readonly [RetainedSizeNumericMeasure, DeltaField])[] = [
  ["current_record_json_bytes", "current_record_json_bytes_delta"],
  ["record_history_json_bytes", "record_history_json_bytes_delta"],
  ["blob_bytes", "blob_bytes_delta"],
  ["record_rejection_payload_bytes", "record_rejection_payload_bytes_delta"],
  ["record_count", "record_count_delta"],
  ["record_history_count", "record_history_count_delta"],
  ["blob_count", "blob_count_delta"],
  ["record_rejection_count", "record_rejection_count_delta"],
];

/** A record write may move a stream's time bounds; a blob or rejection write cannot. */
function touchesRecords(delta: NormalizedRetainedSizeDelta): boolean {
  return (
    delta.record_count_delta !== 0 ||
    delta.current_record_json_bytes_delta !== 0 ||
    delta.record_history_count_delta !== 0
  );
}

/**
 * Add a size delta to a stream or connection row, creating the row if it is missing. A new row starts dirty, so
 * the next refresh counts what the row's own deltas cannot know about (records written before it existed). Every
 * change bumps `generation`.
 */
function deltaUpsertStatement(
  table: "retained_size_stream" | "retained_size_connection",
  delta: NormalizedRetainedSizeDelta,
  computedAt: string,
  postgres: boolean
): { params: SqlValue[]; sql: string } | null {
  const stream = table === "retained_size_stream";
  if (!(delta.connector_instance_id && delta.connector_id && (!stream || delta.stream))) {
    return null;
  }
  const floor = postgres ? "GREATEST" : "MAX";
  const keys = stream ? ["connector_instance_id", "connector_id", "stream"] : ["connector_instance_id", "connector_id"];
  const keyValues: SqlValue[] = stream
    ? [delta.connector_instance_id, delta.connector_id, delta.stream]
    : [delta.connector_instance_id, delta.connector_id];
  const measures = MEASURE_DELTA_COLUMNS.map(([column]) => column);
  const deltas = MEASURE_DELTA_COLUMNS.map(([, field]) => delta[field]);
  const owned = stream ? [] : ["blob_owned_bytes"];
  const ownedDeltas = stream ? [] : [delta.blob_owned_bytes_delta];
  const columns = [...keys, ...measures, ...owned, "dirty", "computed_at"];
  const insertValues = [...keyValues, ...deltas.map((value) => Math.max(0, value)), ...ownedDeltas.map((value) => Math.max(0, value))];
  const updates = [...measures, ...owned].map((column) => `${column} = ${floor}(0, ${table}.${column} + ?)`);
  const boundsMoved = stream && touchesRecords(delta) ? ", bounds_dirty = 1" : "";
  const sql = `INSERT INTO ${table}(${columns.join(", ")})
     VALUES(${[...insertValues.map(() => "?"), "1", "?"].join(", ")})
     ON CONFLICT (${stream ? "connector_instance_id, stream" : "connector_instance_id"}) DO UPDATE SET
       ${updates.join(",\n       ")}${boundsMoved},
       computed_at = excluded.computed_at,
       generation = ${table}.generation + 1`;
  return { params: [...insertValues, computedAt, ...deltas, ...ownedDeltas], sql };
}

function upsertRowSqlite(table: "retained_size_stream" | "retained_size_connection", rawDelta: RetainedSizeDelta, computedAt: string): void {
  const statement = deltaUpsertStatement(table, normalizedDelta(rawDelta), computedAt, false);
  if (statement) {
    getDb()
      .prepare(statement.sql)
      .run(...statement.params);
  }
}

async function upsertRowPostgres(
  client: PoolClient,
  table: "retained_size_stream" | "retained_size_connection",
  rawDelta: RetainedSizeDelta,
  computedAt: string
): Promise<void> {
  const statement = deltaUpsertStatement(table, normalizedDelta(rawDelta), computedAt, true);
  if (statement) {
    await client.query(forPostgres(statement.sql), statement.params);
  }
}

function upsertStreamRowSqlite(delta: RetainedSizeDelta, computedAt: string): void {
  upsertRowSqlite("retained_size_stream", delta, computedAt);
}

function upsertConnectionRowSqlite(delta: RetainedSizeDelta, computedAt: string): void {
  upsertRowSqlite("retained_size_connection", delta, computedAt);
}

function upsertStreamRowPostgres(client: PoolClient, delta: RetainedSizeDelta, computedAt: string): Promise<void> {
  return upsertRowPostgres(client, "retained_size_stream", delta, computedAt);
}

function upsertConnectionRowPostgres(client: PoolClient, delta: RetainedSizeDelta, computedAt: string): Promise<void> {
  return upsertRowPostgres(client, "retained_size_connection", delta, computedAt);
}

function staleTopMetadata(reason: string, at: string): string {
  return JSON.stringify({
    computed_at: at,
    last_error: sanitizeProjectionError(reason || "retained-size top-N rows are stale"),
    rebuild_status: "idle",
    stale_since: at,
    state: "stale",
  });
}

function markTopRowsDirtySqlite(db: ReturnType<typeof getDb>, reason: string, at = nowIso()): void {
  db.prepare(
    `UPDATE retained_size_top_rows
        SET dirty = 1,
            metadata_json = ?
      WHERE dirty = 0`
  ).run(staleTopMetadata(reason, at));
}

async function markTopRowsDirtyPostgres(client: PoolClient, reason: string, at = nowIso()): Promise<void> {
  await client.query(
    `UPDATE retained_size_top_rows
        SET dirty = 1,
            metadata_json = $1::jsonb
      WHERE dirty = 0`,
    [staleTopMetadata(reason, at)]
  );
}

// ---------------------------------------------------------------------------
// Dirty markers
// ---------------------------------------------------------------------------

/** Best effort: a delta that failed to apply leaves its stream and connection rows for reconcile to repair. */
async function markDeltaRowsDirty(delta: RetainedSizeDelta): Promise<void> {
  if (delta.connectorInstanceId && delta.stream) {
    await markRetainedSizeStreamDirty({ connectorInstanceId: delta.connectorInstanceId, stream: delta.stream });
  }
}

export async function markRetainedSizeStreamDirty({
  connectorInstanceId,
  stream,
}: {
  connectorInstanceId: string;
  stream: string;
}): Promise<void> {
  try {
    await getRetainedSizeStore().markStreamRowsDirty({ connectorInstanceId, stream });
  } catch {
    // Best-effort marker; rebuild will repair.
  }
}

export async function markRetainedSizeConnectionDirty({
  connectorInstanceId,
}: {
  connectorInstanceId: string;
}): Promise<void> {
  try {
    await getRetainedSizeStore().markConnectionRowsDirty({ connectorInstanceId });
  } catch {
    // Best-effort.
  }
}

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

/**
 * Rebuild every retained-size row from the active backend's canonical
 * records/record_changes/blobs tables. The rebuild does NOT rerun
 * connectors or read credentials — it derives bytes/counts from already
 * durable state. On completion, all rows are marked dirty=0 and the
 * global metadata flips to 'fresh'.
 */
export async function rebuildRetainedSize(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await rebuildPostgres();
  } else {
    rebuildSqlite();
  }
}

function rebuildSqlite(subjectId?: string): void {
  const db = getDb();
  const computedAt = nowIso();
  db.transaction(() => {
    db.prepare(BUMP_EPOCH_SQL).run();
    const ownerFilter = subjectId === undefined ? "" : ` WHERE connector_instance_id IN (${ownerConnectionsSql("?")})`;
    const parameters = subjectId === undefined ? [] : [subjectId];
    for (const table of ["retained_size_stream", "retained_size_connection", "retained_size_record_family"]) {
      db.prepare(`DELETE FROM ${table}${ownerFilter}`).run(...parameters);
    }

    const streamAgg = db
      .prepare(
        `SELECT connector_instance_id, connector_id, stream,
                COUNT(*)              AS record_count,
                COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) AS current_record_json_bytes
           FROM records
          WHERE deleted = 0 ${ownerFilter.replace("WHERE", "AND")}
          GROUP BY connector_instance_id, connector_id, stream`
      )
      .all(...parameters);
    const changesAgg = db
      .prepare(
        `SELECT connector_instance_id, connector_id, stream,
                COUNT(*) AS record_history_count,
                COALESCE(SUM(LENGTH(CAST(COALESCE(record_json, '') AS BLOB))), 0) AS record_history_json_bytes
           FROM record_changes${ownerFilter}
          GROUP BY connector_instance_id, connector_id, stream`
      )
      .all(...parameters);
    const blobsAgg = db
      .prepare(
        `SELECT blob_bindings.connector_instance_id AS connector_instance_id,
                blob_bindings.connector_id AS connector_id,
                blob_bindings.stream AS stream,
                COUNT(*) AS blob_count,
                COALESCE(SUM(blobs.size_bytes), 0) AS blob_bytes
           FROM blob_bindings
           JOIN blobs ON blobs.blob_id = blob_bindings.blob_id${ownerFilter.replace("connector_instance_id IN", "blob_bindings.connector_instance_id IN")}
          GROUP BY blob_bindings.connector_instance_id, blob_bindings.connector_id, blob_bindings.stream`
      )
      .all(...parameters);
    const rejectionAgg = db
      .prepare(
        `SELECT connector_instance_id, connector_id, stream,
                COUNT(*) AS record_rejection_count,
                COALESCE(SUM(payload_bytes), 0) AS record_rejection_payload_bytes
           FROM record_rejections${ownerFilter}
          GROUP BY connector_instance_id, connector_id, stream`
      )
      .all(...parameters);

    const merged = mergeAggregateRows(
      streamAgg as AggregateSourceRow[],
      changesAgg as AggregateSourceRow[],
      blobsAgg as AggregateSourceRow[],
      rejectionAgg as AggregateSourceRow[]
    );

    const insertStream = db.prepare(
      `INSERT INTO retained_size_stream(
         connector_instance_id, connector_id, stream,
         current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
         record_count, record_history_count, blob_count, record_rejection_count,
         dirty, computed_at
       )
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    );
    for (const row of merged.streams) {
      insertStream.run(
        row.connector_instance_id,
        row.connector_id,
        row.stream,
        row.current_record_json_bytes,
        row.record_history_json_bytes,
        row.blob_bytes,
        row.record_rejection_payload_bytes,
        row.record_count,
        row.record_history_count,
        row.blob_count,
        row.record_rejection_count,
        computedAt
      );
    }

    const insertConnection = db.prepare(
      `INSERT INTO retained_size_connection(
         connector_instance_id, connector_id,
         current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
         record_count, record_history_count, blob_count, record_rejection_count,
         dirty, computed_at, measured_at, measured_bytes
       )
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    );
    for (const row of merged.connections) {
      insertConnection.run(
        row.connector_instance_id,
        row.connector_id,
        row.current_record_json_bytes,
        row.record_history_json_bytes,
        row.blob_bytes,
        row.record_rejection_payload_bytes,
        row.record_count,
        row.record_history_count,
        row.blob_count,
        row.record_rejection_count,
        computedAt,
        computedAt,
        totalBytesFromMeasures(row)
      );
    }

    // No aggregate row means the complete scan measured zero for this connection.
    db.prepare(
      `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, computed_at, measured_at, measured_bytes)
       SELECT c.connector_instance_id, c.connector_id, 0, ?, ?, 0
         FROM connector_instances c
        WHERE c.owner_subject_id IS NOT NULL
          AND (? IS NULL OR c.owner_subject_id = ?)
       ON CONFLICT(connector_instance_id) DO NOTHING`
    ).run(computedAt, computedAt, subjectId ?? null, subjectId ?? null);

    db.prepare(
      `UPDATE retained_size_connection
          SET blob_owned_bytes = (
            SELECT COALESCE(SUM(size_bytes), 0) FROM blobs
             WHERE blobs.connector_instance_id = retained_size_connection.connector_instance_id
          ),
              initialised = 1
        WHERE (? IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`
    ).run(subjectId ?? null, subjectId ?? null);

    if (subjectId !== undefined) {
      return;
    }

    refreshRetainedSizeTopRowsSqlite(db, computedAt);
  })();
}

async function rebuildPostgres(subjectId?: string): Promise<void> {
  await withPostgresTransaction(async (client: PoolClient) => {
    // All four canonical aggregates must measure the same committed state.
    // A concurrent change that prevents a consistent replacement aborts the rebuild instead of publishing a mixed snapshot.
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await client.query(BUMP_EPOCH_SQL);
    // Every connection's row first, in one order (see `lockConnectionRowPostgres`).
    await client.query(
      `SELECT 1 FROM connector_instances
        WHERE (CAST($1 AS TEXT) IS NULL OR owner_subject_id = $1)
        ORDER BY connector_instance_id FOR NO KEY UPDATE`,
      [subjectId ?? null]
    );
    const computedAt = nowIso();
    const ownerFilter = subjectId === undefined ? "" : ` WHERE connector_instance_id IN (${ownerConnectionsSql("$1")})`;
    const parameters = subjectId === undefined ? [] : [subjectId];
    for (const table of ["retained_size_stream", "retained_size_connection", "retained_size_record_family"]) {
      // biome-ignore lint/performance/noAwaitInLoops: A transaction has one connection and each delete must complete before aggregating.
      await client.query(`DELETE FROM ${table}${ownerFilter}`, parameters);
    }

    const streamAgg = await client.query(
      `SELECT connector_instance_id, connector_id, stream,
              COUNT(*)::bigint AS record_count,
              COALESCE(SUM(octet_length(record_json::text)), 0)::bigint AS current_record_json_bytes
         FROM records
        WHERE deleted = FALSE ${ownerFilter.replace("WHERE", "AND")}
        GROUP BY connector_instance_id, connector_id, stream`,
      parameters
    );
    const changesAgg = await client.query(
      `SELECT connector_instance_id, connector_id, stream,
              COUNT(*)::bigint AS record_history_count,
              COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0)::bigint AS record_history_json_bytes
         FROM record_changes${ownerFilter}
        GROUP BY connector_instance_id, connector_id, stream`,
      parameters
    );
    const blobsAgg = await client.query(
      `SELECT blob_bindings.connector_instance_id AS connector_instance_id,
              blob_bindings.connector_id AS connector_id,
              blob_bindings.stream AS stream,
              COUNT(*)::bigint AS blob_count,
              COALESCE(SUM(blobs.size_bytes), 0)::bigint AS blob_bytes
         FROM blob_bindings
         JOIN blobs ON blobs.blob_id = blob_bindings.blob_id${ownerFilter.replace("connector_instance_id IN", "blob_bindings.connector_instance_id IN")}
        GROUP BY blob_bindings.connector_instance_id, blob_bindings.connector_id, blob_bindings.stream`,
      parameters
    );
    const rejectionAgg = await client.query(
      `SELECT connector_instance_id, connector_id, stream,
              COUNT(*)::bigint AS record_rejection_count,
              COALESCE(SUM(payload_bytes), 0)::bigint AS record_rejection_payload_bytes
         FROM record_rejections${ownerFilter}
        GROUP BY connector_instance_id, connector_id, stream`,
      parameters
    );
    const merged = mergeAggregateRows(streamAgg.rows, changesAgg.rows, blobsAgg.rows, rejectionAgg.rows);

    await runSequentially(merged.streams, async (row) => {
      await client.query(
        `INSERT INTO retained_size_stream(
           connector_instance_id, connector_id, stream,
           current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
           record_count, record_history_count, blob_count, record_rejection_count,
           dirty, computed_at
         )
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12)`,
        [
          row.connector_instance_id,
          row.connector_id,
          row.stream,
          row.current_record_json_bytes,
          row.record_history_json_bytes,
          row.blob_bytes,
          row.record_rejection_payload_bytes,
          row.record_count,
          row.record_history_count,
          row.blob_count,
          row.record_rejection_count,
          computedAt,
        ]
      );
    });

    await runSequentially(merged.connections, async (row) => {
      await client.query(
        `INSERT INTO retained_size_connection(
           connector_instance_id, connector_id,
           current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
           record_count, record_history_count, blob_count, record_rejection_count,
           dirty, computed_at, measured_at, measured_bytes
         )
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $11, $12)`,
        [
          row.connector_instance_id,
          row.connector_id,
          row.current_record_json_bytes,
          row.record_history_json_bytes,
          row.blob_bytes,
          row.record_rejection_payload_bytes,
          row.record_count,
          row.record_history_count,
          row.blob_count,
          row.record_rejection_count,
          computedAt,
          totalBytesFromMeasures(row),
        ]
      );
    });

    // A full rebuild measures also the registered owned connections with no retained rows.
    await client.query(
      `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, computed_at, measured_at, measured_bytes)
       SELECT c.connector_instance_id, c.connector_id, 0, $1, $1, 0
         FROM connector_instances c
        WHERE c.owner_subject_id IS NOT NULL
          AND (CAST($2 AS TEXT) IS NULL OR c.owner_subject_id = $2)
       ON CONFLICT(connector_instance_id) DO NOTHING`,
      [computedAt, subjectId ?? null]
    );

    await client.query(
      `UPDATE retained_size_connection
          SET blob_owned_bytes = (
            SELECT COALESCE(SUM(size_bytes), 0) FROM blobs
             WHERE blobs.connector_instance_id = retained_size_connection.connector_instance_id
          ),
              initialised = 1
        WHERE (CAST($1 AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = $1))`,
      [subjectId ?? null]
    );

    if (subjectId !== undefined) {
      return;
    }

    await refreshRetainedSizeTopRowsPostgres(client, computedAt);
  });
}

function mergeAggregateRows(
  streamAgg: readonly AggregateSourceRow[],
  changesAgg: readonly AggregateSourceRow[],
  blobsAgg: readonly AggregateSourceRow[],
  rejectionAgg: readonly AggregateSourceRow[] = []
) {
  const streams = mergeStreamAggregateRows(streamAgg, changesAgg, blobsAgg, rejectionAgg);
  const connections = aggregateConnectionRows(streams);
  return { connections, streams };
}

function mergeStreamAggregateRows(
  streamAgg: readonly AggregateSourceRow[],
  changesAgg: readonly AggregateSourceRow[],
  blobsAgg: readonly AggregateSourceRow[],
  rejectionAgg: readonly AggregateSourceRow[] = []
): StreamAggregate[] {
  const map = new Map<string, StreamAggregate>();
  const ensure = (row: AggregateSourceRow): StreamAggregate => {
    const key = `${row.connector_instance_id}\u0000${row.connector_id}\u0000${row.stream}`;
    const entry = map.get(key);
    if (!entry) {
      const created: StreamAggregate = {
        connector_id: row.connector_id,
        connector_instance_id: row.connector_instance_id,
        stream: row.stream,
        ...emptyMeasures(),
      };
      map.set(key, created);
      return created;
    }
    return entry;
  };
  for (const row of streamAgg) {
    applyRecordAggregate(ensure(row), row);
  }
  for (const row of changesAgg) {
    applyRecordHistoryAggregate(ensure(row), row);
  }
  for (const row of blobsAgg) {
    applyBlobAggregate(ensure(row), row);
  }
  for (const row of rejectionAgg) {
    applyRejectionAggregate(ensure(row), row);
  }
  return [...map.values()];
}

function applyRecordAggregate(entry: StreamAggregate, row: AggregateSourceRow): void {
  entry.current_record_json_bytes = Number(row.current_record_json_bytes || 0);
  entry.record_count = Number(row.record_count || 0);
}

function applyRecordHistoryAggregate(entry: StreamAggregate, row: AggregateSourceRow): void {
  entry.record_history_json_bytes = Number(row.record_history_json_bytes || 0);
  entry.record_history_count = Number(row.record_history_count || 0);
}

function applyBlobAggregate(entry: StreamAggregate, row: AggregateSourceRow): void {
  entry.blob_bytes = Number(row.blob_bytes || 0);
  entry.blob_count = Number(row.blob_count || 0);
}

function applyRejectionAggregate(entry: StreamAggregate, row: AggregateSourceRow): void {
  entry.record_rejection_payload_bytes = Number(row.record_rejection_payload_bytes || 0);
  entry.record_rejection_count = Number(row.record_rejection_count || 0);
}

function aggregateConnectionRows(streams: readonly StreamAggregate[]): ConnectionAggregate[] {
  const connections = new Map<string, ConnectionAggregate>();
  for (const row of streams) {
    const key = row.connector_instance_id;
    let conn = connections.get(key);
    if (!conn) {
      conn = {
        connector_id: row.connector_id,
        connector_instance_id: row.connector_instance_id,
        ...emptyMeasures(),
      };
      connections.set(key, conn);
    }
    addMeasures(conn, row);
  }
  return [...connections.values()];
}

function aggregateMeasureRows(rows: readonly RetainedSizeMeasures[]): RetainedSizeMeasures {
  const aggregate = emptyMeasures();
  for (const row of rows) {
    addMeasures(aggregate, row);
  }
  return aggregate;
}

function addMeasures(target: RetainedSizeMeasures, source: RetainedSizeMeasures): void {
  for (const field of RETAINED_SIZE_MEASURE_FIELDS) {
    target[field] += source[field];
  }
}

function freshTopMetadata(computedAt: string): string {
  return JSON.stringify({
    computed_at: computedAt,
    last_error: null,
    rebuild_status: "idle",
    stale_since: null,
    state: "fresh",
  });
}

function topRowIdentity(row: RetainedSizeRow) {
  return {
    blob_id: row.blob_id || null,
    connector_id: row.connector_id || null,
    connector_instance_id: row.connector_instance_id || null,
    record_key: row.record_key || null,
    stream: row.stream || null,
  };
}

function topRowInsertValues(
  row: RetainedSizeRow,
  rank: number,
  scope: RetainedSizeScope,
  measure: RetainedSizeMeasure,
  computedAt: string,
  metadata: string
) {
  const measures = numericMeasures(row);
  const grainKey = row.grain_key;
  const identity = topRowIdentity(row);
  return [
    scope,
    measure,
    rank,
    grainKey,
    identity.connector_instance_id,
    identity.connector_id,
    identity.stream,
    identity.record_key,
    identity.blob_id,
    measures.current_record_json_bytes,
    measures.record_history_json_bytes,
    measures.blob_bytes,
    measures.record_rejection_payload_bytes,
    Number(row.total_retained_bytes || totalBytesFromMeasures(measures)),
    measures.record_count,
    measures.record_history_count,
    measures.blob_count,
    measures.record_rejection_count,
    computedAt,
    metadata,
  ];
}

function insertTopRowsSqlite(
  db: ReturnType<typeof getDb>,
  scope: RetainedSizeScope,
  measure: RetainedSizeMeasure,
  rows: readonly RetainedSizeRow[],
  computedAt: string
): void {
  const metadata = freshTopMetadata(computedAt);
  const insert = db.prepare(
    `INSERT INTO retained_size_top_rows(
       scope, measure, rank, grain_key,
       connector_instance_id, connector_id, stream, record_key, blob_id,
       current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
       total_retained_bytes, record_count, record_history_count, blob_count, record_rejection_count,
       dirty, computed_at, metadata_json
     )
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  );
  rows.forEach((row, index) => {
    insert.run(...topRowInsertValues(row, index + 1, scope, measure, computedAt, metadata));
  });
}

function refreshRetainedSizeTopRowsSqlite(db: ReturnType<typeof getDb>, computedAt: string): void {
  db.prepare("DELETE FROM retained_size_top_rows").run();
  const baseColumns = `
    current_record_json_bytes,
    record_history_json_bytes,
    blob_bytes,
    current_record_json_bytes + record_history_json_bytes + blob_bytes + record_rejection_payload_bytes AS total_retained_bytes,
    record_rejection_payload_bytes,
    record_count,
    record_history_count,
    blob_count,
    record_rejection_count
  `;
  const topMeasures = [...VALID_TOP_MEASURES];
  for (const measure of topMeasures) {
    const orderExpr =
      measure === "total_retained_bytes"
        ? "current_record_json_bytes + record_history_json_bytes + blob_bytes + record_rejection_payload_bytes"
        : measure;
    insertTopRowsSqlite(
      db,
      "connection",
      measure,
      db
        .prepare(
          `SELECT connector_instance_id AS grain_key,
                connector_instance_id,
                connector_id,
                ${baseColumns}
           FROM retained_size_connection
          WHERE NOT ${EMPTY_MEASURED_CONNECTION_SQL}
          ORDER BY ${orderExpr} DESC, connector_instance_id ASC
          LIMIT ?`
        )
        .all(MAX_TOP_LIMIT),
      computedAt
    );
    insertTopRowsSqlite(
      db,
      "stream",
      measure,
      db
        .prepare(
          `SELECT connector_instance_id || char(10) || stream AS grain_key,
                connector_instance_id,
                connector_id,
                stream,
                ${baseColumns}
           FROM retained_size_stream
          ORDER BY ${orderExpr} DESC, connector_instance_id ASC, stream ASC
          LIMIT ?`
        )
        .all(MAX_TOP_LIMIT),
      computedAt
    );
  }

  insertTopRowsSqlite(
    db,
    "record",
    "current_record_json_bytes",
    db
      .prepare(
        `SELECT connector_instance_id || char(10) || stream || char(10) || record_key AS grain_key,
              connector_instance_id,
              connector_id,
              stream,
              record_key,
              LENGTH(CAST(record_json AS BLOB)) AS current_record_json_bytes,
              LENGTH(CAST(record_json AS BLOB)) AS total_retained_bytes,
              1 AS record_count
         FROM records
        WHERE deleted = 0
        ORDER BY current_record_json_bytes DESC, connector_instance_id ASC, stream ASC, record_key ASC
        LIMIT ?`
      )
      .all(MAX_TOP_LIMIT),
    computedAt
  );
  insertTopRowsSqlite(
    db,
    "record",
    "record_history_json_bytes",
    db
      .prepare(
        `SELECT connector_instance_id || char(10) || stream || char(10) || record_key AS grain_key,
              connector_instance_id,
              connector_id,
              stream,
              record_key,
              COALESCE(SUM(LENGTH(CAST(COALESCE(record_json, '') AS BLOB))), 0) AS record_history_json_bytes,
              COALESCE(SUM(LENGTH(CAST(COALESCE(record_json, '') AS BLOB))), 0) AS total_retained_bytes,
              COUNT(*) AS record_history_count
         FROM record_changes
        GROUP BY connector_instance_id, connector_id, stream, record_key
        ORDER BY record_history_json_bytes DESC, connector_instance_id ASC, stream ASC, record_key ASC
        LIMIT ?`
      )
      .all(MAX_TOP_LIMIT),
    computedAt
  );
  insertTopRowsSqlite(
    db,
    "record",
    "total_retained_bytes",
    db
      .prepare(
        `WITH keys AS (
         SELECT connector_instance_id, connector_id, stream, record_key
           FROM records
          WHERE deleted = 0
         UNION
         SELECT connector_instance_id, connector_id, stream, record_key
           FROM record_changes
         UNION
         SELECT connector_instance_id, connector_id, stream, record_key
           FROM blob_bindings
       ),
       current_records AS (
         SELECT connector_instance_id, stream, record_key,
                COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) AS current_record_json_bytes,
                COUNT(*) AS record_count
           FROM records
          WHERE deleted = 0
          GROUP BY connector_instance_id, stream, record_key
       ),
       history_records AS (
         SELECT connector_instance_id, stream, record_key,
                COALESCE(SUM(LENGTH(CAST(COALESCE(record_json, '') AS BLOB))), 0) AS record_history_json_bytes,
                COUNT(*) AS record_history_count
           FROM record_changes
          GROUP BY connector_instance_id, stream, record_key
       ),
       record_blobs AS (
         SELECT blob_bindings.connector_instance_id AS connector_instance_id,
                blob_bindings.stream AS stream,
                blob_bindings.record_key AS record_key,
                COALESCE(SUM(blobs.size_bytes), 0) AS blob_bytes,
                COUNT(*) AS blob_count
           FROM blob_bindings
           JOIN blobs ON blobs.blob_id = blob_bindings.blob_id
          GROUP BY blob_bindings.connector_instance_id, blob_bindings.stream, blob_bindings.record_key
       )
       SELECT keys.connector_instance_id || char(10) || keys.stream || char(10) || keys.record_key AS grain_key,
              keys.connector_instance_id,
              keys.connector_id,
              keys.stream,
              keys.record_key,
              COALESCE(current_records.current_record_json_bytes, 0) AS current_record_json_bytes,
              COALESCE(history_records.record_history_json_bytes, 0) AS record_history_json_bytes,
              COALESCE(record_blobs.blob_bytes, 0) AS blob_bytes,
              COALESCE(current_records.current_record_json_bytes, 0)
                + COALESCE(history_records.record_history_json_bytes, 0)
                + COALESCE(record_blobs.blob_bytes, 0) AS total_retained_bytes,
              COALESCE(current_records.record_count, 0) AS record_count,
              COALESCE(history_records.record_history_count, 0) AS record_history_count,
              COALESCE(record_blobs.blob_count, 0) AS blob_count
         FROM keys
         LEFT JOIN current_records
           ON current_records.connector_instance_id = keys.connector_instance_id
          AND current_records.stream = keys.stream
          AND current_records.record_key = keys.record_key
         LEFT JOIN history_records
           ON history_records.connector_instance_id = keys.connector_instance_id
          AND history_records.stream = keys.stream
          AND history_records.record_key = keys.record_key
         LEFT JOIN record_blobs
           ON record_blobs.connector_instance_id = keys.connector_instance_id
          AND record_blobs.stream = keys.stream
          AND record_blobs.record_key = keys.record_key
        ORDER BY total_retained_bytes DESC, keys.connector_instance_id ASC, keys.stream ASC, keys.record_key ASC
        LIMIT ?`
      )
      .all(MAX_TOP_LIMIT),
    computedAt
  );
  insertTopRowsSqlite(
    db,
    "blob",
    "blob_bytes",
    db
      .prepare(
        `SELECT blob_bindings.connector_instance_id || char(10) || blob_bindings.stream || char(10) || blob_bindings.record_key || char(10) || blob_bindings.blob_id AS grain_key,
              blob_bindings.connector_instance_id AS connector_instance_id,
              blob_bindings.connector_id AS connector_id,
              blob_bindings.stream AS stream,
              blob_bindings.record_key AS record_key,
              blob_bindings.blob_id AS blob_id,
              blobs.size_bytes AS blob_bytes,
              blobs.size_bytes AS total_retained_bytes,
              1 AS blob_count
         FROM blob_bindings
         JOIN blobs ON blobs.blob_id = blob_bindings.blob_id
        ORDER BY blobs.size_bytes DESC, blob_bindings.connector_instance_id ASC, blob_bindings.stream ASC, blob_bindings.record_key ASC, blob_bindings.blob_id ASC
        LIMIT ?`
      )
      .all(MAX_TOP_LIMIT),
    computedAt
  );
  insertTopRowsSqlite(
    db,
    "blob",
    "total_retained_bytes",
    db
      .prepare(
        `SELECT blob_bindings.connector_instance_id || char(10) || blob_bindings.stream || char(10) || blob_bindings.record_key || char(10) || blob_bindings.blob_id AS grain_key,
              blob_bindings.connector_instance_id AS connector_instance_id,
              blob_bindings.connector_id AS connector_id,
              blob_bindings.stream AS stream,
              blob_bindings.record_key AS record_key,
              blob_bindings.blob_id AS blob_id,
              blobs.size_bytes AS blob_bytes,
              blobs.size_bytes AS total_retained_bytes,
              1 AS blob_count
         FROM blob_bindings
         JOIN blobs ON blobs.blob_id = blob_bindings.blob_id
        ORDER BY blobs.size_bytes DESC, blob_bindings.connector_instance_id ASC, blob_bindings.stream ASC, blob_bindings.record_key ASC, blob_bindings.blob_id ASC
        LIMIT ?`
      )
      .all(MAX_TOP_LIMIT),
    computedAt
  );
}

async function insertTopRowsPostgres(
  client: PoolClient,
  scope: RetainedSizeScope,
  measure: RetainedSizeMeasure,
  rows: readonly RetainedSizeRow[],
  computedAt: string
): Promise<void> {
  const metadata = freshTopMetadata(computedAt);
  await runSequentially(rows, async (row, index) => {
    const values = topRowInsertValues(row, index + 1, scope, measure, computedAt, metadata);
    await client.query(
      `INSERT INTO retained_size_top_rows(
         scope, measure, rank, grain_key,
         connector_instance_id, connector_id, stream, record_key, blob_id,
         current_record_json_bytes, record_history_json_bytes, blob_bytes,
                record_rejection_payload_bytes,
         total_retained_bytes, record_count, record_history_count, blob_count, record_rejection_count,
         dirty, computed_at, metadata_json
       )
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9,
              $10, $11, $12, $13, $14, $15, $16, $17, $18, 0, $19, $20::jsonb)`,
      values
    );
  });
}

async function refreshRetainedSizeTopRowsPostgres(client: PoolClient, computedAt: string): Promise<void> {
  await client.query("DELETE FROM retained_size_top_rows");
  const topMeasures = [...VALID_TOP_MEASURES];
  await runSequentially(topMeasures, async (measure) => {
    const orderExpr =
      measure === "total_retained_bytes"
        ? "current_record_json_bytes + record_history_json_bytes + blob_bytes + record_rejection_payload_bytes"
        : measure;
    const connectionRows = await client.query(
      `SELECT connector_instance_id AS grain_key,
              connector_instance_id,
              connector_id,
              current_record_json_bytes,
              record_history_json_bytes,
              blob_bytes,
              current_record_json_bytes + record_history_json_bytes + blob_bytes + record_rejection_payload_bytes AS total_retained_bytes,
              record_rejection_payload_bytes,
              record_count,
              record_history_count,
              blob_count,
              record_rejection_count
         FROM retained_size_connection
        WHERE NOT ${EMPTY_MEASURED_CONNECTION_SQL}
        ORDER BY ${orderExpr} DESC, connector_instance_id ASC
        LIMIT $1`,
      [MAX_TOP_LIMIT]
    );
    await insertTopRowsPostgres(client, "connection", measure, connectionRows.rows, computedAt);
    const streamRows = await client.query(
      `SELECT connector_instance_id || chr(10) || stream AS grain_key,
              connector_instance_id,
              connector_id,
              stream,
              current_record_json_bytes,
              record_history_json_bytes,
              blob_bytes,
              current_record_json_bytes + record_history_json_bytes + blob_bytes + record_rejection_payload_bytes AS total_retained_bytes,
              record_rejection_payload_bytes,
              record_count,
              record_history_count,
              blob_count,
              record_rejection_count
         FROM retained_size_stream
        ORDER BY ${orderExpr} DESC, connector_instance_id ASC, stream ASC
        LIMIT $1`,
      [MAX_TOP_LIMIT]
    );
    await insertTopRowsPostgres(client, "stream", measure, streamRows.rows, computedAt);
  });

  const recordCurrentRows = await client.query(
    `SELECT connector_instance_id || chr(10) || stream || chr(10) || record_key AS grain_key,
            connector_instance_id,
            connector_id,
            stream,
            record_key,
            octet_length(record_json::text) AS current_record_json_bytes,
            octet_length(record_json::text) AS total_retained_bytes,
            1 AS record_count
       FROM records
      WHERE deleted = FALSE
      ORDER BY current_record_json_bytes DESC, connector_instance_id ASC, stream ASC, record_key ASC
      LIMIT $1`,
    [MAX_TOP_LIMIT]
  );
  await insertTopRowsPostgres(client, "record", "current_record_json_bytes", recordCurrentRows.rows, computedAt);
  const recordHistoryRows = await client.query(
    `SELECT connector_instance_id || chr(10) || stream || chr(10) || record_key AS grain_key,
            connector_instance_id,
            connector_id,
            stream,
            record_key,
            COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0)::bigint AS record_history_json_bytes,
            COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0)::bigint AS total_retained_bytes,
            COUNT(*)::bigint AS record_history_count
       FROM record_changes
      GROUP BY connector_instance_id, connector_id, stream, record_key
      ORDER BY record_history_json_bytes DESC, connector_instance_id ASC, stream ASC, record_key ASC
      LIMIT $1`,
    [MAX_TOP_LIMIT]
  );
  await insertTopRowsPostgres(client, "record", "record_history_json_bytes", recordHistoryRows.rows, computedAt);

  const recordTotalRows = await client.query(
    `WITH keys AS (
       SELECT connector_instance_id, connector_id, stream, record_key
         FROM records
        WHERE deleted = FALSE
       UNION
       SELECT connector_instance_id, connector_id, stream, record_key
         FROM record_changes
       UNION
       SELECT connector_instance_id, connector_id, stream, record_key
         FROM blob_bindings
     ),
     current_records AS (
       SELECT connector_instance_id, stream, record_key,
              COALESCE(SUM(octet_length(record_json::text)), 0)::bigint AS current_record_json_bytes,
              COUNT(*)::bigint AS record_count
         FROM records
        WHERE deleted = FALSE
        GROUP BY connector_instance_id, stream, record_key
     ),
     history_records AS (
       SELECT connector_instance_id, stream, record_key,
              COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0)::bigint AS record_history_json_bytes,
              COUNT(*)::bigint AS record_history_count
         FROM record_changes
        GROUP BY connector_instance_id, stream, record_key
     ),
     record_blobs AS (
       SELECT blob_bindings.connector_instance_id AS connector_instance_id,
              blob_bindings.stream AS stream,
              blob_bindings.record_key AS record_key,
              COALESCE(SUM(blobs.size_bytes), 0)::bigint AS blob_bytes,
              COUNT(*)::bigint AS blob_count
         FROM blob_bindings
         JOIN blobs ON blobs.blob_id = blob_bindings.blob_id
        GROUP BY blob_bindings.connector_instance_id, blob_bindings.stream, blob_bindings.record_key
     )
     SELECT keys.connector_instance_id || chr(10) || keys.stream || chr(10) || keys.record_key AS grain_key,
            keys.connector_instance_id,
            keys.connector_id,
            keys.stream,
            keys.record_key,
            COALESCE(current_records.current_record_json_bytes, 0)::bigint AS current_record_json_bytes,
            COALESCE(history_records.record_history_json_bytes, 0)::bigint AS record_history_json_bytes,
            COALESCE(record_blobs.blob_bytes, 0)::bigint AS blob_bytes,
            (COALESCE(current_records.current_record_json_bytes, 0)
              + COALESCE(history_records.record_history_json_bytes, 0)
              + COALESCE(record_blobs.blob_bytes, 0))::bigint AS total_retained_bytes,
            COALESCE(current_records.record_count, 0)::bigint AS record_count,
            COALESCE(history_records.record_history_count, 0)::bigint AS record_history_count,
            COALESCE(record_blobs.blob_count, 0)::bigint AS blob_count
       FROM keys
       LEFT JOIN current_records
         ON current_records.connector_instance_id = keys.connector_instance_id
        AND current_records.stream = keys.stream
        AND current_records.record_key = keys.record_key
       LEFT JOIN history_records
         ON history_records.connector_instance_id = keys.connector_instance_id
        AND history_records.stream = keys.stream
        AND history_records.record_key = keys.record_key
       LEFT JOIN record_blobs
         ON record_blobs.connector_instance_id = keys.connector_instance_id
        AND record_blobs.stream = keys.stream
        AND record_blobs.record_key = keys.record_key
      ORDER BY total_retained_bytes DESC, keys.connector_instance_id ASC, keys.stream ASC, keys.record_key ASC
      LIMIT $1`,
    [MAX_TOP_LIMIT]
  );
  await insertTopRowsPostgres(client, "record", "total_retained_bytes", recordTotalRows.rows, computedAt);

  const blobRows = await client.query(
    `SELECT blob_bindings.connector_instance_id || chr(10) || blob_bindings.stream || chr(10) || blob_bindings.record_key || chr(10) || blob_bindings.blob_id AS grain_key,
            blob_bindings.connector_instance_id AS connector_instance_id,
            blob_bindings.connector_id AS connector_id,
            blob_bindings.stream AS stream,
            blob_bindings.record_key AS record_key,
            blob_bindings.blob_id AS blob_id,
            blobs.size_bytes AS blob_bytes,
            blobs.size_bytes AS total_retained_bytes,
            1 AS blob_count
       FROM blob_bindings
       JOIN blobs ON blobs.blob_id = blob_bindings.blob_id
      ORDER BY blobs.size_bytes DESC, blob_bindings.connector_instance_id ASC, blob_bindings.stream ASC, blob_bindings.record_key ASC, blob_bindings.blob_id ASC
      LIMIT $1`,
    [MAX_TOP_LIMIT]
  );
  await insertTopRowsPostgres(client, "blob", "blob_bytes", blobRows.rows, computedAt);
  await insertTopRowsPostgres(client, "blob", "total_retained_bytes", blobRows.rows, computedAt);
}

// ---------------------------------------------------------------------------
// Reconcile (light pass over dirty rows)
// ---------------------------------------------------------------------------

/**
 * Refresh the stored figures of rows marked dirty, from the canonical tables.
 *
 * Each row is refreshed by its own step: read its generation, recompute, publish only if the generation is still
 * the one that was read. A record write, a purge or a dirty mark that lands in between has bumped the generation,
 * so the older totals are dropped and the row stays dirty for the next step. A connection row is marked clean only
 * when none of its streams is dirty, so a half-refreshed connection is never published as complete.
 *
 * `limit` bounds the streams one call refreshes; `residual` says there are more. Without a subject this is the
 * whole-database pass (tests and maintenance); the stream time bounds are refreshed only for a person.
 */
export interface ReconcileOptions {
  /** Runs after a row is recomputed and before it is published: the point a concurrent write could land. */
  beforePublish?: (row: { kind: "stream" | "connection" }) => void | Promise<void>;
  /** The work this run may do before it stops and leaves the rest for the next run. Without one, a run is unbounded. */
  budget?: WorkBudget;
  limit?: number;
  /** How long one PostgreSQL statement of the run may take before it is cancelled. */
  readTimeoutMs?: number;
}

/**
 * What one refresh run may spend: a count of work units (a stream measured, a connection seeded) and a span of
 * time. A run that has spent it stops, and what it did not reach stays dirty or cold for the next run.
 */
export interface WorkBudget {
  exhausted(): boolean;
  /** Milliseconds until the clock runs out; 0 once it has. A statement of the run may not be given longer. */
  remainingMs(): number;
  /**
   * Spend one unit. False, with nothing spent, when the budget has run out, or when spending it would leave fewer
   * than `keep` units for work that must still run.
   */
  take(keep?: number): boolean;
  /** Units not yet spent. */
  unitsLeft(): number;
}

export function workBudget({ milliseconds, units }: { milliseconds: number; units: number }): WorkBudget {
  const deadline = Date.now() + milliseconds;
  let left = units;
  const exhausted = () => left <= 0 || Date.now() >= deadline;
  return {
    exhausted,
    remainingMs: () => Math.max(0, deadline - Date.now()),
    take(keep = 0) {
      if (exhausted() || left <= keep) {
        return false;
      }
      left -= 1;
      return true;
    },
    unitsLeft: () => left,
  };
}

/** One PostgreSQL statement of a refresh may not run longer than this; a hung one ends the run instead of holding it. */
export const REFRESH_STATEMENT_TIMEOUT_MS = 30_000;

/** How long past the statement's own limit a phase may take: time for the server to cancel and answer. */
const REFRESH_PHASE_GRACE_MS = 5000;

/**
 * The statements of one refresh run. On PostgreSQL each runs in its own transaction with a statement timeout, so a
 * read that hangs is cancelled, the run ends with an error, and the caller's single-flight job is cleared.
 *
 * The run's time is a limit checked between statements, not a total deadline. SQLite statements are synchronous and
 * cannot be cancelled, so `withinMs` does nothing there: a statement that is already running finishes, and the run
 * stops before the next one. On PostgreSQL `withinMs` is a deadline the statement helper owns when the configured limit
 * leaves room for it: it cancels the statement then, with its own cancel, while the server's statement timeout stays at
 * the configured limit. When the configured limit leaves no room, the server's timeout is armed at `withinMs` and its
 * firing is a failure. Each phase around the
 * statement (getting a connection, BEGIN, COMMIT, and the server answering a cancel) may take up to
 * `REFRESH_PHASE_GRACE_MS` more, so a run can end that much past its time. It is not made tighter because a real
 * total deadline would need the shared helper's phase limits changed, which #1134 owns; the overrun is bounded
 * by one grace per phase of the one statement in flight.
 */
interface RefreshSql {
  /** `withinMs`, when given, caps this one statement: it is cancelled when that time is spent, if that is sooner than the configured limit. SQLite ignores it. */
  all<T extends QueryResultRow = RetainedSizeRow>(sql: string, params?: readonly unknown[], withinMs?: number): Promise<T[]>;
  /** `connection`: the connection whose size rows the statement changes; its own row is locked first (see `lockConnectionRowPostgres`). */
  run(sql: string, params?: readonly unknown[], withinMs?: number, connection?: ConnectionLock): Promise<number>;
}

interface ConnectionLock {
  id: unknown;
  /** Give up at once (SQLSTATE 55P03) instead of waiting for a save that holds the row. */
  noWait?: boolean;
}

function refreshSql(options: ReconcileOptions): RefreshSql {
  if (!isPostgresStorageBackend()) {
    return { all: (sql, params = []) => sqlAll(sql, [...params]), run: (sql, params) => sqlRun(sql, params) };
  }
  const configuredMs = Math.max(1, Math.trunc(options.readTimeoutMs ?? REFRESH_STATEMENT_TIMEOUT_MS));
  // The server cancels a slow statement at its limit; every other phase (getting a connection, BEGIN, COMMIT)
  // has its own client-side bound a little above it, so no phase can leave the run, and the person's job, hanging.
  const timed = (sql: string, params: readonly unknown[], withinMs: number | undefined, connection?: ConnectionLock) => {
    const timeoutMs = Math.max(1, Math.trunc(Math.min(configuredMs, withinMs ?? Number.POSITIVE_INFINITY)));
    const pool = getPostgresPool();
    // The run's own deadline is the helper's to enforce only when the configured limit leaves room for it (see
    // `deadlineBackstopMinMs`). Then the server's timeout stays at the configured limit, a backstop whose firing is a
    // failure. When it does not (a short configured limit, or a run with almost no time left on a long one), the
    // deadline is not dropped: the server's timeout is armed at the shorter of the two, and its firing is a failure.
    const withDeadline = withinMs !== undefined && configuredMs >= deadlineBackstopMinMs(timeoutMs) && withinMs < configuredMs;
    return boundedPostgresStatement(pool, forPostgres(sql), params, {
      ...(withDeadline ? { deadline: { afterMs: timeoutMs, cancel: cancelOnNewConnection(pool) } } : {}),
      lockFirst: connection && {
        text: connection.noWait ? `${LOCK_CONNECTION_ROW_SQL} NOWAIT` : LOCK_CONNECTION_ROW_SQL,
        values: [connection.id],
      },
      phaseTimeoutMs: timeoutMs + REFRESH_PHASE_GRACE_MS,
      statementTimeoutMs: withDeadline ? configuredMs : timeoutMs,
    });
  };
  return {
    all: async <T extends QueryResultRow>(sql: string, params: readonly unknown[] = [], withinMs?: number) =>
      (await timed(sql, params, withinMs)).rows as T[],
    run: async (sql, params = [], withinMs, connection) => (await timed(sql, params, withinMs, connection)).rowCount ?? 0,
  };
}

/**
 * A seeding statement the run's own deadline ended: a quiet stop. It is one only when the statement helper's own
 * cancel returned true for that statement at the run's deadline (`endedByDeadline`). PostgreSQL
 * gives an administrator's `pg_cancel_backend` and the configured statement timeout the same SQLSTATE (57014), and
 * those are failures the caller sees. The server's message is kept so the stop can be read back from the result.
 */
export interface SeedStop {
  /** The run's deadline the statement was given, in ms from the start of the statement call. */
  boundMs: number;
  /** The server's message, as the driver gave it ("canceling statement due to statement timeout", "... due to user request"). */
  message: string;
  phase: string;
  /** How long the statement ran, on a monotonic clock. */
  ranMs: number;
}

export interface ReconcileResult {
  connections: number;
  residual?: number;
  /** Every stop a seeding pass took for its deadline, with the server's own message. Absent when there were none. */
  stops?: SeedStop[];
  streams: number;
}

/** The person a pass is for, or null for the install-wide pass a `SystemScope` declares. */
function ownerOf(scope: StorageScope): string | null {
  const checked = requireStorageScope(scope);
  return checked.kind === "person" ? checked.personId : null;
}

/** The install-wide pass (tests and maintenance): refreshes every dirty row and the top rows. */
export async function reconcileDirtyRetainedSize(scope: SystemScope): Promise<ReconcileResult> {
  return await reconcileStored(scope, {}, refreshSql({}));
}

/**
 * One person's pass: their cold connections are seeded first, then their dirty rows are refreshed. If the budget
 * ran out before every cold connection was seeded, the result says work is left.
 */
export async function reconcilePersonalRetainedSize(
  scope: PersonScope,
  options: ReconcileOptions = {}
): Promise<ReconcileResult> {
  const db = refreshSql(options);
  // Seeding must not take everything while a stream waits to be measured: a person with many cold connections
  // would otherwise spend every run seeding and never publish a figure. Seeding keeps a unit, and half the time, for
  // measuring; a one-unit budget cannot keep one, so seeding and measuring take that unit in turns.
  const { budget } = options;
  const measuringWaits = budget ? await hasDirtyStream(scope, db) : false;
  const seedUntil = !budget
    ? Number.POSITIVE_INFINITY
    : Date.now() + (measuringWaits ? budget.remainingMs() / 2 : budget.remainingMs());
  const keepUnits = budget && measuringWaits ? unitsKeptForMeasuring(scope, budget) : 0;
  const seeded = await seedColdConnections(scope, options, db, keepUnits, seedUntil);
  const result = await reconcileStored(scope, options, db);
  if (seeded.failure !== undefined) {
    // A stream's write that the configured limit cancelled: the other streams were seeded and measured first, so
    // the run made what progress it could, and the failure is reported instead of hidden.
    throw seeded.failure;
  }
  const reported = seeded.stops.length > 0 ? { ...result, stops: seeded.stops } : result;
  return seeded.complete ? reported : { ...reported, residual: 1 };
}

/**
 * Streams whose seeding write was cancelled, by the run's time or by the configured limit, and how often in a row.
 * The next run writes the streams that have not been cancelled first, so one slow stream cannot take every run's
 * turn and keep the ones behind it, and the connection, from advancing. In memory: a restart starts over, which only
 * puts the stream back in order. A stream leaves the map when its row is written.
 */
export class SeedDeferrals {
  private readonly byPerson = new Map<string, Map<string, number>>();

  private readonly capPerPerson: number;

  private readonly capPeople: number;

  /**
   * `capPerPerson`: how many streams one person may have deferred; past it the oldest entry goes, one at a time.
   * `capPeople`: how many people may hold entries; past it the person who deferred longest ago goes, so a person who
   * has left, with a stream that was never seeded, does not stay in memory.
   */
  constructor(capPerPerson = 1000, capPeople = 1000) {
    this.capPerPerson = capPerPerson;
    this.capPeople = capPeople;
  }

  defer(scope: PersonScope, key: string): void {
    const { personId } = requirePersonScope(scope);
    const mine = this.byPerson.get(personId) ?? new Map<string, number>();
    const count = (mine.get(key) ?? 0) + 1;
    mine.delete(key); // re-inserted last, so the entries that have not been seen for longest are the ones evicted
    mine.set(key, count);
    while (mine.size > this.capPerPerson) {
      mine.delete(mine.keys().next().value as string);
    }
    this.byPerson.delete(personId); // and the person last, for the same reason
    this.byPerson.set(personId, mine);
    while (this.byPerson.size > this.capPeople) {
      this.byPerson.delete(this.byPerson.keys().next().value as string);
    }
  }

  count(scope: PersonScope, key: string): number {
    const { personId } = requirePersonScope(scope);
    return this.byPerson.get(personId)?.get(key) ?? 0;
  }

  settle(scope: PersonScope, key: string): void {
    const { personId } = requirePersonScope(scope);
    const mine = this.byPerson.get(personId);
    mine?.delete(key);
    if (mine?.size === 0) {
      this.byPerson.delete(personId);
    }
  }

  size(scope: PersonScope): number {
    const { personId } = requirePersonScope(scope);
    return this.byPerson.get(personId)?.size ?? 0;
  }
}

const seedDeferrals = new SeedDeferrals();

/** A row this statement would not wait for is held by another transaction. */
function isLockNotAvailable(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "55P03";
}

/** The server cancelled the statement (SQLSTATE 57014), for whatever reason. A phase limit is a different error. */
function isStatementCancel(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "57014";
}

/**
 * The people whose turn it is to seed, the next time a one-unit run finds both seeding and measuring waiting. Bounded
 * like `SeedDeferrals`: past `capPeople` the person who was added longest ago goes, which only gives that person's
 * next run the measuring turn first, so a person who left does not stay in memory.
 */
export class SeedingTurns {
  private readonly people = new Set<string>();

  private readonly capPeople: number;

  constructor(capPeople = 1000) {
    this.capPeople = capPeople;
  }

  /** True when it was the person's turn to seed (the turn is spent); otherwise the turn passes to seeding next time. */
  takeTurn(scope: PersonScope): boolean {
    const { personId } = requirePersonScope(scope);
    if (this.people.delete(personId)) {
      return true;
    }
    this.people.add(personId);
    while (this.people.size > this.capPeople) {
      this.people.delete(this.people.values().next().value as string);
    }
    return false;
  }

  size(): number {
    return this.people.size;
  }
}

const seedingTurns = new SeedingTurns();

function unitsKeptForMeasuring(scope: PersonScope, budget: WorkBudget): number {
  if (budget.unitsLeft() > 1) {
    return 1;
  }
  return seedingTurns.takeTurn(scope) ? 0 : 1;
}

async function hasDirtyStream(scope: PersonScope, db: RefreshSql): Promise<boolean> {
  const { personId } = requirePersonScope(scope);
  const found = await db.all(
    `SELECT 1 AS found FROM retained_size_stream
      WHERE (dirty <> 0 OR bounds_dirty <> 0)
        AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)
      LIMIT 1`,
    [personId]
  );
  return found.length > 0;
}

/**
 * Heal a clean stream row that says it holds nothing while its seeded live count says otherwise: such a row is
 * otherwise trusted forever (a bounds-only visit never remeasures it, and a delta never marks it dirty), so the
 * connection's totals stay wrong. Marking it (and its connection, whose sums would otherwise stay stale) dirty
 * queues one full remeasure; after that the count agrees, so the heal does not repeat. Bounded by the wrong-row
 * predicate itself and by the owner's connections. The seeded count is the maintained count plus, on Postgres,
 * the seed offset (see record-live-counts.ts); SQLite has no offsets table.
 */
async function healCleanZeroStreams(owner: string | null, db: RefreshSql, withinMs?: number): Promise<void> {
  const offsetOf = (alias: string) =>
    isPostgresStorageBackend()
      ? `+ COALESCE((SELECT delta FROM record_live_count_offsets
                      WHERE connector_instance_id = ${alias}.connector_instance_id AND stream = ${alias}.stream), 0)`
      : "";
  const seededLiveCount = (alias: string) =>
    `(COALESCE((SELECT live_count FROM record_live_counts
                  WHERE connector_instance_id = ${alias}.connector_instance_id AND stream = ${alias}.stream), 0)
      ${offsetOf(alias)})`;
  // The seeded count alone is not proof: a stale-positive count over a truly empty stream would re-dirty it on
  // every pass. One live record must exist too (the first index hit ends the probe).
  const liveRecordExists = (alias: string) =>
    `EXISTS (SELECT 1 FROM records live
              WHERE live.connector_instance_id = ${alias}.connector_instance_id AND live.stream = ${alias}.stream
                AND live.deleted = ${isPostgresStorageBackend() ? "FALSE" : "0"})`;
  const wrongStream = `dirty = 0 AND record_count = 0
        AND EXISTS (SELECT 1 FROM record_live_count_seeds seed
                     WHERE seed.connector_instance_id = retained_size_stream.connector_instance_id
                       AND seed.seeded_at IS NOT NULL)
        AND ${seededLiveCount("retained_size_stream")} > 0
        AND ${liveRecordExists("retained_size_stream")}`;
  const wrong = `EXISTS (
      SELECT 1 FROM retained_size_stream wrong
       WHERE wrong.connector_instance_id = retained_size_connection.connector_instance_id
         AND wrong.dirty = 0 AND wrong.record_count = 0
         AND EXISTS (SELECT 1 FROM record_live_count_seeds seed
                      WHERE seed.connector_instance_id = wrong.connector_instance_id AND seed.seeded_at IS NOT NULL)
         AND ${seededLiveCount("wrong")} > 0
         AND ${liveRecordExists("wrong")})`;
  const connections = await db.all<{ connector_instance_id: string }>(
    `SELECT connector_instance_id FROM retained_size_connection
      WHERE dirty = 0 AND ${wrong}
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [owner, owner],
    withinMs
  );
  // A clean wrong stream under a connection that is already dirty is healed too.
  const streams = await db.all<{ connector_instance_id: string }>(
    `SELECT DISTINCT connector_instance_id FROM retained_size_stream
      WHERE ${wrongStream}
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [owner, owner],
    withinMs
  );
  for (const id of new Set([...connections, ...streams].map((row) => row.connector_instance_id))) {
    // biome-ignore lint/performance/noAwaitInLoops: one connection at a time.
    await healConnection(id).catch((error: unknown) => {
      // The connection is being saved to right now: the next run heals it.
      if (!isLockNotAvailable(error)) throw error;
    });
  }

  // Connection first: the stream update below clears the predicate this one matches on. Both bump generation, as
  // every other dirty mark does, so a reconcile publishing this connection between the two updates misses its
  // generation guard and retries instead of storing totals summed from the still-wrong stream.
  async function healConnection(id: string): Promise<void> {
    const connection = { id, noWait: true };
    await db.run(
      `UPDATE retained_size_connection SET dirty = 1, generation = generation + 1
        WHERE connector_instance_id = ? AND dirty = 0 AND ${wrong}`,
      [id],
      withinMs,
      connection
    );
    await db.run(
      `UPDATE retained_size_stream SET dirty = 1, generation = generation + 1
        WHERE connector_instance_id = ? AND ${wrongStream}`,
      [id],
      withinMs,
      connection
    );
  }
}

async function reconcileStored(scope: StorageScope, options: ReconcileOptions, db: RefreshSql): Promise<ReconcileResult> {
  const { budget, limit } = options;
  const owner = ownerOf(scope);
  // The heal is best effort and takes only the run's time: a run with no time left, or a heal that time (or the
  // configured limit) cancels, leaves it to the next run instead of failing this one.
  const healWithin = budget ? budget.remainingMs() : undefined;
  if (healWithin === undefined || healWithin > 0) {
    await healCleanZeroStreams(owner, db, healWithin).catch((error: unknown) => {
      if (!isStatementCancel(error)) throw error;
    });
  }
  const streams = await db.all<RetainedSizeRow>(
    `SELECT connector_instance_id, connector_id, stream
       FROM retained_size_stream
      WHERE (dirty <> 0 OR (CAST(? AS TEXT) IS NOT NULL AND bounds_dirty <> 0))
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))
      ORDER BY connector_instance_id, stream${limit === undefined ? "" : " LIMIT ?"}`,
    limit === undefined ? [owner, owner, owner] : [owner, owner, owner, limit + 1]
  );
  const result: ReconcileResult = { connections: 0, streams: 0 };
  let lostPublishes = 0;
  await measureEmptyConnections(owner, db);
  for (const row of streams.slice(0, limit)) {
    if (budget && !budget.take()) {
      return { ...result, residual: 1 };
    }
    // biome-ignore lint/performance/noAwaitInLoops: Each row is read, recomputed and published as one step.
    const outcome = await refreshStoredStream(scope, row, options, db);
    if (outcome === "published") {
      result.streams += 1;
    } else if (outcome === "lost") {
      lostPublishes += 1;
    }
  }
  if (limit !== undefined && streams.length > limit) {
    return { ...result, residual: 1 };
  }

  const connections = await db.all<RetainedSizeRow>(
    `SELECT connector_instance_id FROM retained_size_connection
      WHERE ${CONNECTION_NEEDS_PASS_SQL}
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [owner, owner]
  );
  for (const row of connections) {
    // A connection is a sum of its streams: cheap, so it costs no unit, but a spent clock ends the run.
    if (budget?.exhausted()) {
      return { ...result, residual: 1 };
    }
    // biome-ignore lint/performance/noAwaitInLoops: Each row is read, recomputed and published as one step.
    const outcome = await refreshStoredConnection(scope, row, db, options);
    if (outcome === "published") {
      result.connections += 1;
    } else if (outcome === "lost") {
      lostPublishes += 1;
    }
  }
  if (owner === null) {
    await refreshTopRows();
  }
  // A guarded publish that missed (a write, a stream refresh or a rebuild landed after the read) changed nothing, so
  // the row is still waiting. Say so: the caller asks again instead of taking the pass for done.
  return lostPublishes > 0 || (await hasPendingWork(owner, db)) ? { ...result, residual: 1 } : result;
}

/** True while a stream is dirty or a connection is dirty, unmeasured, or has moved since it was measured. */
async function hasPendingWork(owner: string | null, db: RefreshSql): Promise<boolean> {
  const [stream] = await db.all(
    `SELECT 1 AS found FROM retained_size_stream
      WHERE (dirty <> 0 OR (CAST(? AS TEXT) IS NOT NULL AND bounds_dirty <> 0))
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))
      LIMIT 1`,
    [owner, owner, owner]
  );
  if (stream) {
    return true;
  }
  const [connection] = await db.all(
    `SELECT 1 AS found FROM retained_size_connection
      WHERE ${CONNECTION_NEEDS_PASS_SQL}
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))
      LIMIT 1`,
    [owner, owner]
  );
  return connection !== undefined;
}

/**
 * An owned connection that holds nothing has no row to seed, so nothing would ever say it was measured and its
 * person's size would stay blank. The pass measures it: a zero row, plus whatever blob bytes it owns. A write that
 * lands afterwards finds the row and the connection is seeded like any other.
 */
async function measureEmptyConnections(owner: string | null, db: RefreshSql): Promise<void> {
  const at = nowIso();
  await db.run(
    `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, computed_at, measured_at, measured_bytes, blob_owned_bytes)
     SELECT ci.connector_instance_id, ci.connector_id, 0, CAST(? AS TEXT), CAST(? AS TEXT), 0,
            COALESCE((SELECT SUM(size_bytes) FROM blobs WHERE connector_instance_id = ci.connector_instance_id), 0)
       FROM connector_instances ci
      WHERE ${EMPTY_UNMEASURED_CONNECTION_SQL}
        AND (CAST(? AS TEXT) IS NULL OR ci.owner_subject_id = ?)
      ORDER BY ci.connector_instance_id${isPostgresStorageBackend() ? " FOR NO KEY UPDATE OF ci" : ""}
     ON CONFLICT(connector_instance_id) DO NOTHING`,
    [at, at, owner, owner]
  );
}

async function refreshTopRows(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await withPostgresTransaction(async (client: PoolClient) => {
      await refreshRetainedSizeTopRowsPostgres(client, nowIso());
    });
    return;
  }
  // Replace the install-wide ranking as one publish, as the Postgres path does.
  // Personal rankings come directly from owner-filtered sources, not this cache.
  const db = getDb();
  db.transaction(() => refreshRetainedSizeTopRowsSqlite(db, nowIso()))();
}

/** Rows one SQLite statement of a refresh reads before the other requests have their turn. */
const SQLITE_REFRESH_PAGE_ROWS = 500;

/** One stream of a connection. With an owner, only while the connection is that person's. */
interface StreamOf {
  connectorInstanceId: string;
  owner: string | null;
  stream: string;
}

/**
 * Read one stream's rows on SQLite a page at a time, in the order of an index that starts with the connection and the
 * stream, and return each page's figures. SQLite runs a statement on the thread that serves every request, so one
 * statement over a list of 100,000 records keeps every page waiting for seconds. After each page the job rests as
 * long as the page took, so other requests have at least half of the time.
 *
 * A save may land between two pages. It bumps the row's generation, which the caller read first, so the figures are
 * then not published and the row stays waiting: the same rule PostgreSQL follows between two statements.
 */
async function readStreamInPagesSqlite(
  db: RefreshSql,
  from: { columns: string; key: "record_key" | "version"; table: "records" | "record_changes" },
  figures: { params?: readonly unknown[]; sql: string },
  { connectorInstanceId, owner, stream }: StreamOf
): Promise<RetainedSizeRow[]> {
  const pages: RetainedSizeRow[] = [];
  let last: unknown;
  for (;;) {
    const started = performance.now();
    // biome-ignore lint/performance/noAwaitInLoops: Each page starts after the last key of the one before.
    const [page] = await db.all<RetainedSizeRow>(
      `SELECT COUNT(*) AS page_rows, MAX(${from.key}) AS page_last, ${figures.sql}
         FROM (SELECT ${from.key}, ${from.columns} FROM ${from.table}
                WHERE connector_instance_id = ? AND stream = ?
                  AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))${last === undefined ? "" : ` AND ${from.key} > ?`}
                ORDER BY ${from.key} LIMIT ${SQLITE_REFRESH_PAGE_ROWS})`,
      [...(figures.params ?? []), connectorInstanceId, stream, owner, owner, ...(last === undefined ? [] : [last])]
    );
    if (page) {
      pages.push(page);
    }
    if (Number(page?.page_rows ?? 0) < SQLITE_REFRESH_PAGE_ROWS) {
      return pages;
    }
    last = page?.page_last;
    await rest(performance.now() - started);
  }
}

/** What the stream's records and history add up to, read a page at a time (SQLite). */
async function readRecordMeasuresSqlite(db: RefreshSql, of: StreamOf): Promise<RetainedSizeRow> {
  const records = await readStreamInPagesSqlite(
    db,
    { columns: "deleted, record_json", key: "record_key", table: "records" },
    { sql: "COUNT(*) FILTER (WHERE deleted = 0) AS n, COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))) FILTER (WHERE deleted = 0), 0) AS bytes" },
    of
  );
  const changes = await readStreamInPagesSqlite(
    db,
    { columns: "record_json", key: "version", table: "record_changes" },
    { sql: "COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(COALESCE(record_json, '') AS BLOB))), 0) AS bytes" },
    of
  );
  const total = (pages: readonly RetainedSizeRow[], field: "bytes" | "n") => pages.reduce((sum, page) => sum + Number(page[field] ?? 0), 0);
  return {
    current_record_json_bytes: total(records, "bytes"),
    record_count: total(records, "n"),
    record_history_count: total(changes, "n"),
    record_history_json_bytes: total(changes, "bytes"),
  };
}

/** The range of the stream's record times, read a page at a time (SQLite). */
async function readRecordTimeSqlite(db: RefreshSql, field: string, of: StreamOf): Promise<RetainedSizeRow> {
  const path = jsonPathForTopLevelField(field);
  const pages = await readStreamInPagesSqlite(
    db,
    { columns: "deleted, record_json", key: "record_key", table: "records" },
    {
      params: [path, path],
      sql: "MIN(json_extract(record_json, ?)) FILTER (WHERE deleted = 0) AS low, MAX(json_extract(record_json, ?)) FILTER (WHERE deleted = 0) AS high",
    },
    of
  );
  // SQLite orders the pages' values too, so numbers and text among them sort as they do inside one page.
  const [row] = await db.all<RetainedSizeRow>(
    `SELECT (SELECT MIN(value) FROM json_each(?)) AS earliest_record_time,
            (SELECT MAX(value) FROM json_each(?)) AS latest_record_time`,
    [JSON.stringify(pages.map((page) => page.low)), JSON.stringify(pages.map((page) => page.high))]
  );
  return row ?? {};
}

/** What the stream's own records, history, blob bindings and rejections add up to. SQLite reads the first two in pages. */
function streamMeasuresStatement(): string {
  const postgres = isPostgresStorageBackend();
  const here = "connector_instance_id = ? AND stream = ?";
  const recordMeasures = `
    (SELECT COUNT(*) FROM records WHERE ${here} AND deleted = FALSE) AS record_count,
    (SELECT COALESCE(SUM(octet_length(record_json::text)), 0) FROM records WHERE ${here} AND deleted = FALSE) AS current_record_json_bytes,
    (SELECT COUNT(*) FROM record_changes WHERE ${here}) AS record_history_count,
    (SELECT COALESCE(SUM(octet_length(COALESCE(record_json::text, ''))), 0) FROM record_changes WHERE ${here}) AS record_history_json_bytes,`;
  return `SELECT${postgres ? recordMeasures : ""}
    (SELECT COUNT(*) FROM blob_bindings WHERE ${here}) AS blob_count,
    (SELECT COALESCE(SUM(blobs.size_bytes), 0)
       FROM blob_bindings JOIN blobs ON blobs.blob_id = blob_bindings.blob_id
      WHERE blob_bindings.connector_instance_id = ? AND blob_bindings.stream = ?) AS blob_bytes,
    (SELECT COUNT(*) FROM record_rejections WHERE ${here}) AS record_rejection_count,
    (SELECT COALESCE(SUM(payload_bytes), 0) FROM record_rejections WHERE ${here}) AS record_rejection_payload_bytes
  WHERE (CAST(? AS TEXT) IS NULL OR CAST(? AS TEXT) IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`;
}

function consentTimeFieldOf(manifest: unknown, stream: string): string | null {
  let parsed = manifest;
  if (typeof manifest === "string") {
    try {
      parsed = JSON.parse(manifest);
    } catch {
      return null;
    }
  }
  const streams = (parsed as { streams?: unknown } | null | undefined)?.streams;
  if (!Array.isArray(streams)) {
    return null;
  }
  const field = (streams.find((candidate) => candidate?.name === stream) as { consent_time_field?: unknown } | undefined)
    ?.consent_time_field;
  return typeof field === "string" && field ? field : null;
}

/** When a stream's records were taken in, and the range of its manifest consent_time_field. */
async function readStreamBounds(
  scope: StorageScope,
  db: RefreshSql,
  connectorInstanceId: string,
  connectorId: string,
  stream: string
) {
  const owner = ownerOf(scope);
  const postgres = isPostgresStorageBackend();
  const [manifest] = await db.all<{ manifest: unknown }>("SELECT manifest FROM connectors WHERE connector_id = ?", [
    connectorId,
  ]);
  const field = consentTimeFieldOf(manifest?.manifest, stream);
  // On PostgreSQL one statement reads both ranges. On SQLite an index holds the first and the last time a record was
  // taken in, and only the record times need the records themselves.
  const recordTime = field && postgres
    ? "MIN(record_json ->> ?) AS earliest_record_time, MAX(record_json ->> ?) AS latest_record_time"
    : "NULL AS earliest_record_time, NULL AS latest_record_time";
  const [stored] = await db.all<RetainedSizeRow>(
    `SELECT MIN(emitted_at) AS earliest_ingested_at, MAX(emitted_at) AS latest_ingested_at, ${recordTime}
       FROM records
      WHERE connector_instance_id = ? AND stream = ? AND deleted = ${postgres ? "FALSE" : "0"}
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [...(field && postgres ? [field, field] : []), connectorInstanceId, stream, owner, owner]
  );
  const row: RetainedSizeRow = {
    ...stored,
    ...(field && !postgres ? await readRecordTimeSqlite(db, field, { connectorInstanceId, owner, stream }) : {}),
  };
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  return {
    consent_time_field: field,
    earliest_ingested_at: text(row?.earliest_ingested_at),
    earliest_record_time: text(row?.earliest_record_time),
    latest_ingested_at: text(row?.latest_ingested_at),
    latest_record_time: text(row?.latest_record_time),
  };
}

/**
 * What a refresh step did: `published` the new figures; `lost` the race (a write, another refresh or a rebuild got
 * there first, so the row is unchanged and still waiting); or found `nothing` to do.
 */
type RefreshOutcome = "published" | "lost" | "nothing";

async function refreshStoredStream(
  scope: StorageScope,
  row: RetainedSizeRow,
  options: ReconcileOptions,
  db: RefreshSql
): Promise<RefreshOutcome> {
  const owner = ownerOf(scope);
  const epoch = await readEpoch(db);
  const key = [row.connector_instance_id, row.stream];
  const [current] = await db.all<RetainedSizeRow>(
    `SELECT dirty, bounds_dirty, generation, record_count FROM retained_size_stream
      WHERE connector_instance_id = ? AND stream = ?
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [...key, owner, owner]
  );
  if (!current) {
    return "nothing";
  }
  const generation = Number(current.generation);
  const sets: string[] = [];
  const values: SqlValue[] = [];
  const bounds =
    owner !== null && Number(current.bounds_dirty) !== 0
      ? await readStreamBounds(scope, db, String(row.connector_instance_id), String(row.connector_id), String(row.stream))
      : null;
  // Invariant: live records (a non-null earliest bound) under a stored count of zero mean the measures are
  // wrong, not merely the bounds, so remeasure in this same publish instead of trusting the clean row.
  const boundsProveWrongZero = bounds !== null && bounds.earliest_ingested_at !== null && Number(current.record_count) === 0;
  if (Number(current.dirty) !== 0 || boundsProveWrongZero) {
    const recordMeasures = isPostgresStorageBackend()
      ? null
      : await readRecordMeasuresSqlite(db, {
          connectorInstanceId: String(row.connector_instance_id),
          owner,
          stream: String(row.stream),
        });
    const [measures] = await db.all<RetainedSizeRow>(streamMeasuresStatement(), [
      ...(recordMeasures ? [] : [...key, ...key, ...key, ...key]),
      ...key,
      ...key,
      ...key,
      ...key,
      owner,
      row.connector_instance_id,
      owner,
    ]);
    if (!measures) {
      return "nothing";
    }
    const numbers = numericMeasures({ ...measures, ...recordMeasures });
    for (const field of RETAINED_SIZE_MEASURE_FIELDS) {
      sets.push(`${field} = ?`);
      values.push(numbers[field]);
    }
    sets.push("dirty = 0");
  }
  if (bounds !== null) {
    for (const [column, value] of Object.entries(bounds)) {
      sets.push(`${column} = ?`);
      values.push(value);
    }
    sets.push("bounds_dirty = 0");
  }
  if (sets.length === 0) {
    return "nothing";
  }
  await options.beforePublish?.({ kind: "stream" });
  const published = await db.run(
    `UPDATE retained_size_stream
        SET ${sets.join(", ")}, computed_at = ?, generation = generation + 1
      WHERE connector_instance_id = ? AND stream = ? AND generation = ?
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))
        AND ${EPOCH_IS_SQL}`,
    [...values, nowIso(), ...key, generation, owner, owner, epoch],
    undefined,
    { id: row.connector_instance_id }
  );
  if (published > 0 && boundsProveWrongZero && Number(current.dirty) === 0) {
    // The connection's sums were published from the wrong zero and nothing else queues them again.
    await db.run(
      `UPDATE retained_size_connection SET dirty = 1, generation = generation + 1
        WHERE connector_instance_id = ?
          AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
      [row.connector_instance_id, owner, owner],
      undefined,
      { id: row.connector_instance_id }
    );
  }
  return published > 0 ? "published" : "lost";
}

/** A connection's figures are the sum of its streams, plus the blobs it stored itself. */
async function refreshStoredConnection(
  scope: StorageScope,
  row: RetainedSizeRow,
  db: RefreshSql,
  options: ReconcileOptions
): Promise<RefreshOutcome> {
  const owner = ownerOf(scope);
  const epoch = await readEpoch(db);
  const id = row.connector_instance_id;
  const [current] = await db.all<RetainedSizeRow>(
    `SELECT generation FROM retained_size_connection
      WHERE connector_instance_id = ?
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [id, owner, owner]
  );
  if (!current) {
    return "nothing";
  }
  const [sums] = await db.all<RetainedSizeRow>(
    `SELECT ${RETAINED_SIZE_MEASURE_FIELDS.map((field) => `COALESCE(SUM(${field}), 0) AS ${field}`).join(", ")},
            COALESCE(SUM(generation), 0) AS stream_generations
       FROM retained_size_stream
      WHERE connector_instance_id = ?
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [id, owner, owner]
  );
  const [owned] = await db.all<RetainedSizeRow>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM blobs
      WHERE connector_instance_id = ?
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))`,
    [id, owner, owner]
  );
  const numbers = numericMeasures(sums ?? {});
  // Proven complete: the connection was seeded (every stream it holds has a row) and no stream is waiting to be
  // measured. Then the sum is a full measurement and People may show it; otherwise the last one stays.
  const noDirtyStream = "NOT EXISTS (SELECT 1 FROM retained_size_stream WHERE connector_instance_id = ? AND dirty <> 0)";
  const at = nowIso();
  // The streams' generations were read with the sums. A stream another pass refreshed since then (it clears the
  // stream's dirty flag without moving the connection's generation) makes the sums old, so the publish must miss.
  await options.beforePublish?.({ kind: "connection" });
  const published = await db.run(
    `UPDATE retained_size_connection
        SET ${RETAINED_SIZE_MEASURE_FIELDS.map((field) => `${field} = ?`).join(", ")},
            blob_owned_bytes = ?,
            measured_at = CASE WHEN initialised <> 0 AND ${noDirtyStream} THEN ? ELSE measured_at END,
            measured_bytes = CASE WHEN initialised <> 0 AND ${noDirtyStream} THEN ? ELSE measured_bytes END,
            measured_generation = CASE WHEN initialised <> 0 AND ${noDirtyStream} THEN ? ELSE measured_generation END,
            dirty = CASE WHEN EXISTS (
              SELECT 1 FROM retained_size_stream WHERE connector_instance_id = ? AND dirty <> 0
            ) THEN 1 ELSE 0 END,
            computed_at = ?,
            generation = generation + 1
      WHERE connector_instance_id = ? AND generation = ?
        AND (SELECT COALESCE(SUM(generation), 0) FROM retained_size_stream WHERE connector_instance_id = ?) = ?
        AND (CAST(? AS TEXT) IS NULL OR connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?))
        AND ${EPOCH_IS_SQL}`,
    [
      ...RETAINED_SIZE_MEASURE_FIELDS.map((field) => numbers[field]),
      Number(owned?.bytes ?? 0),
      id,
      at,
      id,
      totalBytesFromMeasures(numbers),
      id,
      Number(current.generation) + 1,
      id,
      at,
      id,
      Number(current.generation),
      id,
      Number(sums?.stream_generations ?? 0),
      owner,
      owner,
      epoch,
    ],
    undefined,
    { id }
  );
  return published > 0 ? "published" : "lost";
}

/**
 * Connections that hold records, history, blobs or rejections but whose stored figures are not initialised: they
 * have no connection row yet (they predate the stored figures), or only a row a write created, which knows the
 * streams that write touched and no others. Cheap: one flag and four existence probes, only for those.
 */
export async function listColdConnectionIds(scope: PersonScope): Promise<string[]> {
  return (await coldConnections(scope, refreshSql({}))).map((row) => row.connector_instance_id);
}

async function coldConnections(
  scope: PersonScope,
  db: RefreshSql,
  withinMs?: number
): Promise<{ connector_id: string; connector_instance_id: string }[]> {
  return await db.all<{ connector_id: string; connector_instance_id: string }>(
    `SELECT ci.connector_instance_id AS connector_instance_id, ci.connector_id AS connector_id
       FROM connector_instances ci
      WHERE ci.owner_subject_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM retained_size_connection r
           WHERE r.connector_instance_id = ci.connector_instance_id AND r.initialised <> 0)
        AND (EXISTS (SELECT 1 FROM records WHERE connector_instance_id = ci.connector_instance_id)
          OR EXISTS (SELECT 1 FROM record_changes WHERE connector_instance_id = ci.connector_instance_id)
          OR EXISTS (SELECT 1 FROM blob_bindings WHERE connector_instance_id = ci.connector_instance_id)
          OR EXISTS (SELECT 1 FROM record_rejections WHERE connector_instance_id = ci.connector_instance_id))`,
    [requirePersonScope(scope).personId],
    withinMs
  );
}

/**
 * The streams one connection holds anything in, found without reading its records. Each of records, record_changes
 * and blob_bindings is walked by a loose index scan: the smallest stream, then the smallest one above it, and so on.
 * Every step is one index seek, so the cost is the number of streams, not the number of rows; a connection with
 * millions of records costs the same as one with a hundred. Each walk starts with the owner check, so the walk of a
 * connection that is not the person's ends at once. The check sits outside the MIN query on purpose: joined to it,
 * PostgreSQL stops answering MIN from the index. Rejections have no stream index, but a connection holds at most a
 * small, fixed number of them (the rejection quota), so reading them all is bounded.
 */
export const CONNECTION_STREAMS = {
  params: (id: string, scope: PersonScope): string[] => {
    const { personId } = requirePersonScope(scope);
    return [...[id, personId, id, id], ...[id, personId, id, id], ...[id, personId, id, id], personId, id];
  },
  sql: `WITH RECURSIVE
        records_streams(stream) AS (
          SELECT CASE WHEN EXISTS (SELECT 1 FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?)
                      THEN (SELECT MIN(stream) FROM records WHERE connector_instance_id = ?) END
          UNION ALL
          SELECT (SELECT MIN(stream) FROM records WHERE connector_instance_id = ? AND stream > records_streams.stream)
            FROM records_streams WHERE records_streams.stream IS NOT NULL
        ),
        record_changes_streams(stream) AS (
          SELECT CASE WHEN EXISTS (SELECT 1 FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?)
                      THEN (SELECT MIN(stream) FROM record_changes WHERE connector_instance_id = ?) END
          UNION ALL
          SELECT (SELECT MIN(stream) FROM record_changes WHERE connector_instance_id = ? AND stream > record_changes_streams.stream)
            FROM record_changes_streams WHERE record_changes_streams.stream IS NOT NULL
        ),
        blob_bindings_streams(stream) AS (
          SELECT CASE WHEN EXISTS (SELECT 1 FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?)
                      THEN (SELECT MIN(stream) FROM blob_bindings WHERE connector_instance_id = ?) END
          UNION ALL
          SELECT (SELECT MIN(stream) FROM blob_bindings WHERE connector_instance_id = ? AND stream > blob_bindings_streams.stream)
            FROM blob_bindings_streams WHERE blob_bindings_streams.stream IS NOT NULL
        )
       SELECT stream FROM records_streams WHERE stream IS NOT NULL
       UNION SELECT stream FROM record_changes_streams WHERE stream IS NOT NULL
       UNION SELECT stream FROM blob_bindings_streams WHERE stream IS NOT NULL
       UNION SELECT DISTINCT stream FROM record_rejections WHERE owner_subject_id = ? AND connector_instance_id = ?`,
} as const;

/** What a seeding pass did: `complete` when every cold connection was seeded; `failure` when a stream's write was cancelled by the configured limit. */
interface SeedOutcome {
  complete: boolean;
  failure?: unknown;
  stops: SeedStop[];
}

/** The record of a cancelled statement the run took for its deadline: the server's message and what armed the bound. */
function stopOf(error: unknown): SeedStop {
  const origin = timeoutOriginOf(error);
  return {
    boundMs: origin?.boundMs ?? 0,
    message: error instanceof Error ? error.message : String(error),
    phase: origin?.phase ?? "statement",
    ranMs: origin?.ranMs ?? 0,
  };
}

/**
 * Initialise a cold connection's stored figures: a dirty row for every stream it holds anything in that has none
 * (a stream a write already created keeps its row), then the connection row, marked initialised and dirty. The
 * connection row goes last and only when every stream has its row, so a stop part way leaves the connection cold.
 *
 * The seeding is resumable and bounded by `seedUntil` (a clock reading in milliseconds) and by the run's own clock.
 * Before each stream, and before the connection row, the time left is read: when none is left the run stops, and when some is, that is the
 * most the next statement may take. Only a statement that the run's own deadline armed and cancelled (`endedByDeadline`)
 * is a clean stop: the stream goes behind the others for the next run, and what is left stays cold. A write the
 * configured limit cancels, or any other cancellation, is a failure: it is kept, the streams behind it are still
 * seeded, the connection stays cold, and the failure is reported when the pass ends; any other error is thrown at
 * once. The next run lists the streams again, skips the ones that have rows, and writes only the rest, so no stream
 * is written twice. Each connection a run starts costs one unit of its budget. Nothing but the stored rows is lost
 * if the run stops or the process restarts: the cold and dirty state is durable.
 */
async function seedColdConnections(
  scope: PersonScope,
  options: ReconcileOptions,
  db: RefreshSql,
  keepUnits: number,
  seedUntil: number
): Promise<SeedOutcome> {
  const { personId } = requirePersonScope(scope);
  // The time this run's seeding may still use: its own share, and never more than the whole run has left.
  const left = () => Math.min(seedUntil - Date.now(), options.budget?.remainingMs() ?? Number.POSITIVE_INFINITY);
  // The insert locks the connection's row as it reads it, before it writes the size row (see `lockConnectionRowPostgres`).
  const connectionRowFirst = isPostgresStorageBackend() ? " FOR NO KEY UPDATE" : "";
  let failure: unknown;
  let complete = true;
  const stops: SeedStop[] = [];
  const finish = (done: boolean): SeedOutcome => ({ complete: done, stops, ...(failure === undefined ? {} : { failure }) });
  try {
    if (left() <= 0) {
      return finish(false);
    }
    for (const { connector_id: connectorId, connector_instance_id: id } of await coldConnections(scope, db, left())) {
      if (left() <= 0 || (options.budget && !options.budget.take(keepUnits))) {
        return finish(false);
      }
      // biome-ignore lint/performance/noAwaitInLoops: One connection is seeded before the next.
      const found = await db.all<{ stream: string }>(CONNECTION_STREAMS.sql, CONNECTION_STREAMS.params(id, scope), left());
      const have = new Set(
        (
          await db.all<{ stream: string }>(
            `SELECT stream FROM retained_size_stream
              WHERE connector_instance_id = ?
                AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)`,
            [id, personId],
            left()
          )
        ).map((row) => row.stream)
      );
      const deferred = (stream: string) => seedDeferrals.count(scope, `${id}\u0000${stream}`);
      const missing = found
        .filter((row) => !have.has(row.stream))
        .sort((x, y) => deferred(x.stream) - deferred(y.stream) || (x.stream < y.stream ? -1 : 1));
      let everyStreamSeeded = true;
      for (const { stream } of missing) {
        if (left() <= 0) {
          return finish(false);
        }
        try {
          // biome-ignore lint/performance/noAwaitInLoops: Rows of one connection are written in order.
          await db.run(
            `INSERT INTO retained_size_stream(connector_instance_id, connector_id, stream, dirty)
             SELECT CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), 1
               FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?${connectionRowFirst}
             ON CONFLICT (connector_instance_id, stream) DO NOTHING`,
            [id, connectorId, stream, id, personId],
            left()
          );
          seedDeferrals.settle(scope, `${id}\u0000${stream}`);
        } catch (error) {
          if (!isStatementCancel(error)) {
            throw error;
          }
          seedDeferrals.defer(scope, `${id}\u0000${stream}`);
          if (endedByDeadline(error)) {
            // The run's time is spent: stop cleanly, and say so with the server's reason. The stream is behind the others next time.
            stops.push(stopOf(error));
            return finish(false);
          }
          failure ??= error;
          everyStreamSeeded = false;
        }
      }
      if (!everyStreamSeeded) {
        // A connection with a stream that failed stays cold; the connections behind it are still seeded.
        complete = false;
        continue;
      }
      if (left() <= 0) {
        return finish(false);
      }
      await db.run(
        `INSERT INTO retained_size_connection(connector_instance_id, connector_id, dirty, initialised)
         SELECT CAST(? AS TEXT), CAST(? AS TEXT), 1, 1
           FROM connector_instances WHERE connector_instance_id = ? AND owner_subject_id = ?${connectionRowFirst}
         ON CONFLICT (connector_instance_id) DO UPDATE SET
           dirty = 1, initialised = 1, generation = retained_size_connection.generation + 1`,
        [id, connectorId, id, personId],
        left()
      );
    }
    return finish(complete);
  } catch (error) {
    // A statement the run's own deadline cancelled is the run reaching its time, not a fault: what is left stays cold.
    if (endedByDeadline(error)) {
      stops.push(stopOf(error));
      return finish(false);
    }
    throw error;
  }
}

/** One person's stored figures, as the dataset summary reads them: no record is read. */
/**
 * The person's stored figures, and whether a refresh still has work: a connection never counted (`cold`), or any
 * stream or connection the next pass would visit (`pending`). Reads the size rows only, never records.
 */
/**
 * What survives of each named archived entry, from its stored per-stream figures: how many records it holds and the
 * first and last time one was saved. A count not yet computed or behind a pending recount is unknown (`null`); so are
 * the days while their bounds are. Like `listRetainedSizeStreams`, this reads by connection: callers pass only entries
 * they have already found among the person's own connections.
 */
export async function readArchivedEntryFacts(connectorInstanceIds: readonly string[]): Promise<Map<string, ArchivedEntryFacts>> {
  const ids = [...new Set(connectorInstanceIds)];
  const store = getRetainedSizeStore();
  const read = await Promise.all(ids.map(async (connectorInstanceId) =>
    [connectorInstanceId, (await store.listStreamRows({ connectorInstanceId })) as RetainedSizeRow[]] as const));
  return new Map(read.flatMap(([id, rows]) => (rows.length ? [[id, archivedEntryFactsOf(rows)] as const] : [])));
}

function archivedEntryFactsOf(rows: readonly RetainedSizeRow[]): ArchivedEntryFacts {
  const counted = rows.every((row) => Number(row.dirty ?? 1) === 0);
  const bounded = counted && rows.every((row) => Number(row.bounds_dirty ?? 1) === 0);
  const days = (field: "earliest_ingested_at" | "latest_ingested_at") =>
    rows.flatMap((row) => (typeof row[field] === "string" && row[field] ? [row[field] as string] : [])).sort();
  return {
    record_count: counted ? rows.reduce((total, row) => total + Number(row.record_count ?? 0), 0) : null,
    saved_from: bounded ? days("earliest_ingested_at")[0] ?? null : null,
    saved_until: bounded ? days("latest_ingested_at").at(-1) ?? null : null,
  };
}

export async function listPersonalStoredFigures(scope: PersonScope) {
  const { personId } = requirePersonScope(scope);
  const [streams, connections, cold, pending] = await Promise.all([
    personalProjectionRows("retained_size_stream", scope),
    personalProjectionRows("retained_size_connection", scope),
    listColdConnectionIds(scope),
    hasPendingWork(personId, refreshSql({})),
  ]);
  return { cold: cold.length > 0, connections, pending, streams };
}
