// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import type { SystemScope } from "../person-scope.ts";
import { type PostgresTransactionClient, postgresQuery } from "../postgres-storage.ts";

const DEFAULT_LIST_LIMIT = 25;
// Keep comfortably below SQLite's historical 999 bind floor. The public page
// is smaller, but this store is also usable by maintenance callers.
const SQLITE_INSTANCE_ID_CHUNK_SIZE = 900;

/** Raw `acquisition_batches` row as returned by the storage backends. */
interface AcquisitionBatchRow {
  accepted_count: number | string | null;
  acquisition_method: string;
  artifact_sha256: string | null;
  batch_id: string;
  connector_id: string;
  connector_instance_id: string | null;
  created_at: string;
  duplicate_count: number | string | null;
  event_time_end: string | null;
  event_time_start: string | null;
  failed_count: number | string | null;
  media_coverage_json: string | null;
  owner_subject_id: string;
  parsed_count: number | string | null;
  parser_version: string | null;
  receipt_json: string | null;
  skipped_count: number | string | null;
  source_format: string | null;
  status: string;
  updated_at: string;
  uploaded_file_name: string | null;
  warnings_json: string | null;
}

/** Domain view of an acquisition batch (camelCase, JSON columns parsed). */
export interface AcquisitionBatch {
  acceptedCount: number | null;
  acquisitionMethod: string;
  artifactSha256: string | null;
  batchId: string;
  connectorId: string;
  connectorInstanceId: string | null;
  createdAt: string;
  duplicateCount: number | null;
  eventTimeEnd: string | null;
  eventTimeStart: string | null;
  failedCount: number | null;
  mediaCoverage: unknown;
  ownerSubjectId: string;
  parsedCount: number | null;
  parserVersion: string | null;
  receipt: unknown;
  skippedCount: number | null;
  sourceFormat: string | null;
  status: string;
  updatedAt: string;
  uploadedFileName: string | null;
  warnings: unknown;
}

/** Caller-supplied owner-artifact batch insert record. */
export interface AcquisitionBatchInsert {
  acceptedCount?: number | null;
  acquisitionMethod?: string;
  artifactSha256: string | null;
  batchId?: string;
  connectorId: string;
  connectorInstanceId: string;
  createdAt?: string;
  duplicateCount?: number | null;
  eventTimeEnd?: string | null;
  eventTimeStart?: string | null;
  failedCount?: number | null;
  mediaCoverage?: unknown;
  now?: string;
  ownerSubjectId: string;
  parsedCount?: number | null;
  parserVersion?: string | null;
  receipt?: unknown;
  skippedCount?: number | null;
  sourceFormat?: string | null;
  status?: string;
  updatedAt?: string;
  uploadedFileName?: string | null;
  warnings?: unknown;
}

interface MarkCommittedOptions {
  acceptedCount?: number;
  failedCount?: number;
  updatedAt?: string;
  batchId?: string;
}
interface ListOptions {
  limit?: number;
  legacyOnly?: boolean;
}

/** Normalized insert payload (all columns resolved, JSON serialized). */
interface NormalizedInsert {
  acceptedCount: number;
  acquisitionMethod: string;
  artifactSha256: string | null;
  batchId: string;
  connectorId: string;
  connectorInstanceId: string;
  createdAt: string;
  duplicateCount: number;
  eventTimeEnd: string | null;
  eventTimeStart: string | null;
  failedCount: number;
  mediaCoverageJson: string;
  ownerSubjectId: string;
  parsedCount: number | null;
  parserVersion: string | null;
  receiptJson: string;
  skippedCount: number;
  sourceFormat: string | null;
  status: string;
  updatedAt: string;
  uploadedFileName: string | null;
  warningsJson: string;
}

export interface SqliteAcquisitionBatchStore {
  findByArtifactHash: (ownerSubjectId: string, connectorId: string, artifactSha256: string) => AcquisitionBatch | null;
  get: (batchId: string) => AcquisitionBatch | null;
  insertOwnerArtifactBatch: (record: AcquisitionBatchInsert) => AcquisitionBatch | null;
  listByConnection: (connectorInstanceId: string, opts?: ListOptions) => (AcquisitionBatch | null)[];
  listByConnectionIds: (connectorInstanceIds: readonly string[], opts?: ListOptions) => Map<string, AcquisitionBatch[]>;
  markCommittedForConnection: (connectorInstanceId: string, opts?: MarkCommittedOptions) => AcquisitionBatch | null;
}

export interface PostgresAcquisitionBatchStore {
  findByArtifactHash: (
    ownerSubjectId: string,
    connectorId: string,
    artifactSha256: string
  ) => Promise<AcquisitionBatch | null>;
  get: (batchId: string) => Promise<AcquisitionBatch | null>;
  insertOwnerArtifactBatch: (record: AcquisitionBatchInsert) => Promise<AcquisitionBatch | null>;
  listByConnection: (connectorInstanceId: string, opts?: ListOptions) => Promise<(AcquisitionBatch | null)[]>;
  listByConnectionIds: (
    connectorInstanceIds: readonly string[],
    opts?: ListOptions
  ) => Promise<Map<string, AcquisitionBatch[]>>;
  markCommittedForConnection: (
    connectorInstanceId: string,
    opts?: MarkCommittedOptions
  ) => Promise<AcquisitionBatch | null>;
}

/** The artifact that the records of one request came from. */
export interface RecordProvenance {
  readonly acquisitionMethod: string;
  readonly batchId: string;
}

/** A record with a compound key has no provenance row. */
function provenanceKey(record: { readonly key?: unknown }): string[] {
  return typeof record.key === "string" && record.key.length > 0 ? [record.key] : [];
}

/** Say where records came from, in the transaction that saves them. Saying it again changes nothing. */
export async function recordProvenancePostgres(
  _scope: SystemScope,
  client: PostgresTransactionClient,
  connectorInstanceId: string,
  { acquisitionMethod, batchId }: RecordProvenance,
  records: readonly { readonly key?: unknown; readonly stream: string }[]
): Promise<void> {
  const keyed = records.flatMap((record) => provenanceKey(record).map((key) => ({ key, stream: record.stream })));
  if (keyed.length === 0) {
    return;
  }
  await client.query(
    `INSERT INTO record_acquisition_provenance(
       connector_instance_id, stream, record_key, batch_id, acquisition_method, created_at
     )
     SELECT $1, sent.stream, sent.record_key, $2, $3, $4
       FROM unnest($5::text[], $6::text[]) AS sent(stream, record_key)
     ON CONFLICT (connector_instance_id, stream, record_key, batch_id) DO NOTHING`,
    [
      connectorInstanceId,
      batchId,
      acquisitionMethod,
      new Date().toISOString(),
      keyed.map((record) => record.stream),
      keyed.map((record) => record.key),
    ]
  );
}

/** `recordProvenancePostgres` for one record, inside the caller's SQLite write transaction. */
export function recordProvenanceSqlite(
  _scope: SystemScope,
  connectorInstanceId: string,
  { acquisitionMethod, batchId }: RecordProvenance,
  record: { readonly key?: unknown; readonly stream: string }
): void {
  for (const recordKey of provenanceKey(record)) {
    // REVIEWED-DYNAMIC: store-owned provenance mutation.
    execDynamicSqlAcknowledged(
      `INSERT OR IGNORE INTO record_acquisition_provenance(
         connector_instance_id, stream, record_key, batch_id, acquisition_method, created_at
       )
       VALUES(?, ?, ?, ?, ?, ?)`,
      [connectorInstanceId, record.stream, recordKey, batchId, acquisitionMethod, new Date().toISOString()]
    );
  }
}

function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function makeAcquisitionBatchId(ownerSubjectId: string, connectorId: string, artifactSha256: string): string {
  return `ab_${hashKey(`${ownerSubjectId}\n${connectorId}\n${artifactSha256}`).slice(0, 24)}`;
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (value === null) {
    return fallback;
  }
  if (typeof value !== "string") {
    return value ?? fallback;
  }
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function mapRow(row: AcquisitionBatchRow | null | undefined): AcquisitionBatch | null {
  if (!row) {
    return null;
  }
  return {
    acceptedCount: numberOrNull(row.accepted_count),
    acquisitionMethod: row.acquisition_method,
    artifactSha256: row.artifact_sha256,
    batchId: row.batch_id,
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    createdAt: row.created_at,
    duplicateCount: numberOrNull(row.duplicate_count),
    eventTimeEnd: row.event_time_end,
    eventTimeStart: row.event_time_start,
    failedCount: numberOrNull(row.failed_count),
    mediaCoverage: parseJson(row.media_coverage_json, null),
    ownerSubjectId: row.owner_subject_id,
    parsedCount: numberOrNull(row.parsed_count),
    parserVersion: row.parser_version,
    receipt: parseJson(row.receipt_json, null),
    skippedCount: numberOrNull(row.skipped_count),
    sourceFormat: row.source_format,
    status: row.status,
    updatedAt: row.updated_at,
    uploadedFileName: row.uploaded_file_name,
    warnings: parseJson(row.warnings_json, []),
  };
}

function sqliteGetOne(sql: string, params: readonly (string | number | null)[] = []): AcquisitionBatchRow | null {
  return [...iterateDynamicSqlAcknowledged<AcquisitionBatchRow>(sql, params)][0] ?? null;
}

function sqliteList(sql: string, params: readonly (string | number | null)[] = []): AcquisitionBatchRow[] {
  return [...iterateDynamicSqlAcknowledged<AcquisitionBatchRow>(sql, params)];
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
}

function batchMap(rows: readonly AcquisitionBatchRow[]): Map<string, AcquisitionBatch[]> {
  const result = new Map<string, AcquisitionBatch[]>();
  for (const row of rows) {
    const batch = mapRow(row);
    if (batch?.connectorInstanceId) {
      const values = result.get(batch.connectorInstanceId) ?? [];
      values.push(batch);
      result.set(batch.connectorInstanceId, values);
    }
  }
  return result;
}

interface RequiredInsertFields {
  artifactSha256: string | null;
  connectorId: string;
  connectorInstanceId: string;
  ownerSubjectId: string;
}

// Assert the four fields that have no fallback and would otherwise persist an
// invalid owner-artifact batch. Throws the same messages the inline guards did.
function assertRequiredInsertFields(record: AcquisitionBatchInsert): RequiredInsertFields {
  if (!record.ownerSubjectId) {
    throw new Error("ownerSubjectId is required.");
  }
  if (!record.connectorId) {
    throw new Error("connectorId is required.");
  }
  if (!record.connectorInstanceId) {
    throw new Error("connectorInstanceId is required.");
  }
  if (!record.artifactSha256 && !record.batchId) {
    throw new Error("artifactSha256 is required for owner-artifact batches.");
  }
  return {
    artifactSha256: record.artifactSha256,
    connectorId: record.connectorId,
    connectorInstanceId: record.connectorInstanceId,
    ownerSubjectId: record.ownerSubjectId,
  };
}

function normalizeInsert(record: AcquisitionBatchInsert): NormalizedInsert {
  const { ownerSubjectId, connectorId, connectorInstanceId, artifactSha256 } = assertRequiredInsertFields(record);
  const now = record.now ?? new Date().toISOString();
  return {
    acceptedCount: record.acceptedCount ?? 0,
    acquisitionMethod: record.acquisitionMethod ?? "owner_artifact",
    artifactSha256,
    batchId: record.batchId ?? makeAcquisitionBatchId(ownerSubjectId, connectorId, artifactSha256 ?? ""),
    connectorId,
    connectorInstanceId,
    createdAt: record.createdAt ?? now,
    duplicateCount: record.duplicateCount ?? 0,
    eventTimeEnd: record.eventTimeEnd ?? null,
    eventTimeStart: record.eventTimeStart ?? null,
    failedCount: record.failedCount ?? 0,
    mediaCoverageJson: stringifyJson(record.mediaCoverage ?? null),
    ownerSubjectId,
    parsedCount: record.parsedCount ?? null,
    parserVersion: record.parserVersion ?? null,
    receiptJson: stringifyJson(record.receipt ?? null),
    skippedCount: record.skippedCount ?? 0,
    sourceFormat: record.sourceFormat ?? null,
    status: record.status ?? "validated",
    updatedAt: record.updatedAt ?? now,
    uploadedFileName: record.uploadedFileName ?? null,
    warningsJson: stringifyJson(record.warnings ?? []),
  };
}

export function createSqliteAcquisitionBatchStore(): SqliteAcquisitionBatchStore {
  return {
    findByArtifactHash(ownerSubjectId: string, connectorId: string, artifactSha256: string): AcquisitionBatch | null {
      // REVIEWED-DYNAMIC: single-row lookup for the store-owned table.
      const row = sqliteGetOne(
        `SELECT *
           FROM acquisition_batches
          WHERE owner_subject_id = ?
            AND connector_id = ?
            AND artifact_sha256 = ?
            AND superseded_by_batch_id IS NULL
          ORDER BY created_at ASC
          LIMIT 1`,
        [ownerSubjectId, connectorId, artifactSha256]
      );
      return mapRow(row);
    },

    get(batchId: string): AcquisitionBatch | null {
      // REVIEWED-DYNAMIC: single-row lookup for the store-owned table.
      return mapRow(sqliteGetOne("SELECT * FROM acquisition_batches WHERE batch_id = ? LIMIT 1", [batchId]));
    },
    insertOwnerArtifactBatch(record: AcquisitionBatchInsert): AcquisitionBatch | null {
      const row = normalizeInsert(record);
      // REVIEWED-DYNAMIC: store-owned mutation; acquisition_batches is created
      // by this change and has no registered query artifact yet.
      execDynamicSqlAcknowledged(
        `INSERT INTO acquisition_batches(
           batch_id, owner_subject_id, connector_id, connector_instance_id,
           acquisition_method, source_format, parser_version, artifact_sha256,
           uploaded_file_name, status, event_time_start, event_time_end,
           parsed_count, accepted_count, duplicate_count, skipped_count, failed_count,
           media_coverage_json, warnings_json, receipt_json, created_at, updated_at
         )
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET
           connector_instance_id = excluded.connector_instance_id,
           uploaded_file_name = excluded.uploaded_file_name,
           updated_at = excluded.updated_at`,
        [
          row.batchId,
          row.ownerSubjectId,
          row.connectorId,
          row.connectorInstanceId,
          row.acquisitionMethod,
          row.sourceFormat,
          row.parserVersion,
          row.artifactSha256,
          row.uploadedFileName,
          row.status,
          row.eventTimeStart,
          row.eventTimeEnd,
          row.parsedCount,
          row.acceptedCount,
          row.duplicateCount,
          row.skippedCount,
          row.failedCount,
          row.mediaCoverageJson,
          row.warningsJson,
          row.receiptJson,
          row.createdAt,
          row.updatedAt,
        ]
      );
      return this.get(row.batchId);
    },

    listByConnection(
      connectorInstanceId: string,
      { limit = DEFAULT_LIST_LIMIT, legacyOnly = false }: ListOptions = {}
    ): (AcquisitionBatch | null)[] {
      // REVIEWED-DYNAMIC: bounded listing for the store-owned table.
      const rows = sqliteList(
        `SELECT *
           FROM acquisition_batches
          WHERE connector_instance_id = ?
            ${legacyOnly ? "AND batch_id NOT IN (SELECT set_id FROM manual_import_sets)" : ""}
          ORDER BY created_at DESC, batch_id DESC
          LIMIT ?`,
        [connectorInstanceId, limit]
      );
      return rows.map(mapRow);
    },

    listByConnectionIds(connectorInstanceIds: readonly string[], { limit = DEFAULT_LIST_LIMIT }: ListOptions = {}) {
      const ids = uniqueIds(connectorInstanceIds);
      if (ids.length === 0) {
        return new Map<string, AcquisitionBatch[]>();
      }
      const rows: AcquisitionBatchRow[] = [];
      for (let start = 0; start < ids.length; start += SQLITE_INSTANCE_ID_CHUNK_SIZE) {
        const chunk = ids.slice(start, start + SQLITE_INSTANCE_ID_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        rows.push(
          ...sqliteList(
            `SELECT * FROM (
               SELECT acquisition_batches.*, ROW_NUMBER() OVER (
                 PARTITION BY connector_instance_id ORDER BY created_at DESC, batch_id DESC
               ) AS row_number
               FROM acquisition_batches
               WHERE connector_instance_id IN (${placeholders})
             ) WHERE row_number <= ?
             ORDER BY connector_instance_id ASC, created_at DESC, batch_id DESC`,
            [...chunk, limit]
          )
        );
      }
      return batchMap(rows);
    },

    markCommittedForConnection(
      connectorInstanceId: string,
      { acceptedCount = 0, failedCount = 0, updatedAt, batchId }: MarkCommittedOptions = {}
    ): AcquisitionBatch | null {
      const now = updatedAt ?? new Date().toISOString();
      // REVIEWED-DYNAMIC: store-owned mutation that targets the latest active
      // batch for one connection.
      execDynamicSqlAcknowledged(
        `UPDATE acquisition_batches
            SET status = CASE WHEN status = 'validated' THEN 'committed' ELSE status END,
                accepted_count = COALESCE(accepted_count, 0) + ?,
                failed_count = COALESCE(failed_count, 0) + ?,
                updated_at = ?
          WHERE batch_id = (
            SELECT batch_id
              FROM acquisition_batches
             WHERE connector_instance_id = ?
               AND status IN ('validated', 'committed')
               ${batchId ? "AND batch_id = ?" : ""}
             ORDER BY created_at DESC, batch_id DESC
             LIMIT 1
          )`,
        [acceptedCount, failedCount, now, connectorInstanceId, ...(batchId ? [batchId] : [])]
      );
      return batchId ? this.get(batchId) : (this.listByConnection(connectorInstanceId, { limit: 1 })[0] ?? null);
    },
  };
}

export function createPostgresAcquisitionBatchStore(): PostgresAcquisitionBatchStore {
  return {
    async findByArtifactHash(
      ownerSubjectId: string,
      connectorId: string,
      artifactSha256: string
    ): Promise<AcquisitionBatch | null> {
      const result = await postgresQuery<AcquisitionBatchRow>(
        `SELECT *
           FROM acquisition_batches
          WHERE owner_subject_id = $1
            AND connector_id = $2
            AND artifact_sha256 = $3
            AND superseded_by_batch_id IS NULL
          ORDER BY created_at ASC
          LIMIT 1`,
        [ownerSubjectId, connectorId, artifactSha256]
      );
      return mapRow(result.rows[0]);
    },

    async get(batchId: string): Promise<AcquisitionBatch | null> {
      const result = await postgresQuery<AcquisitionBatchRow>("SELECT * FROM acquisition_batches WHERE batch_id = $1", [
        batchId,
      ]);
      return mapRow(result.rows[0]);
    },
    async insertOwnerArtifactBatch(record: AcquisitionBatchInsert): Promise<AcquisitionBatch | null> {
      const row = normalizeInsert(record);
      await postgresQuery(
        `INSERT INTO acquisition_batches(
           batch_id, owner_subject_id, connector_id, connector_instance_id,
           acquisition_method, source_format, parser_version, artifact_sha256,
           uploaded_file_name, status, event_time_start, event_time_end,
           parsed_count, accepted_count, duplicate_count, skipped_count, failed_count,
           media_coverage_json, warnings_json, receipt_json, created_at, updated_at
         )
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb, $20::jsonb, $21, $22)
         ON CONFLICT(batch_id) DO UPDATE SET
           connector_instance_id = EXCLUDED.connector_instance_id,
           uploaded_file_name = EXCLUDED.uploaded_file_name,
           updated_at = EXCLUDED.updated_at`,
        [
          row.batchId,
          row.ownerSubjectId,
          row.connectorId,
          row.connectorInstanceId,
          row.acquisitionMethod,
          row.sourceFormat,
          row.parserVersion,
          row.artifactSha256,
          row.uploadedFileName,
          row.status,
          row.eventTimeStart,
          row.eventTimeEnd,
          row.parsedCount,
          row.acceptedCount,
          row.duplicateCount,
          row.skippedCount,
          row.failedCount,
          row.mediaCoverageJson,
          row.warningsJson,
          row.receiptJson,
          row.createdAt,
          row.updatedAt,
        ]
      );
      return await this.get(row.batchId);
    },

    async listByConnection(
      connectorInstanceId: string,
      { limit = DEFAULT_LIST_LIMIT, legacyOnly = false }: ListOptions = {}
    ): Promise<(AcquisitionBatch | null)[]> {
      const result = await postgresQuery<AcquisitionBatchRow>(
        `SELECT *
           FROM acquisition_batches
          WHERE connector_instance_id = $1
            ${legacyOnly ? "AND batch_id NOT IN (SELECT set_id FROM manual_import_sets)" : ""}
          ORDER BY created_at DESC, batch_id DESC
          LIMIT $2`,
        [connectorInstanceId, limit]
      );
      return result.rows.map(mapRow);
    },

    async listByConnectionIds(
      connectorInstanceIds: readonly string[],
      { limit = DEFAULT_LIST_LIMIT }: ListOptions = {}
    ) {
      const ids = uniqueIds(connectorInstanceIds);
      if (ids.length === 0) {
        return new Map<string, AcquisitionBatch[]>();
      }
      const result = await postgresQuery<AcquisitionBatchRow>(
        `SELECT * FROM (
           SELECT acquisition_batches.*, ROW_NUMBER() OVER (
             PARTITION BY connector_instance_id ORDER BY created_at DESC, batch_id DESC
           ) AS row_number
           FROM acquisition_batches
           WHERE connector_instance_id = ANY($1::text[])
         ) ranked WHERE row_number <= $2
         ORDER BY connector_instance_id ASC, created_at DESC, batch_id DESC`,
        [ids, limit]
      );
      return batchMap(result.rows);
    },

    async markCommittedForConnection(
      connectorInstanceId: string,
      { acceptedCount = 0, failedCount = 0, updatedAt, batchId }: MarkCommittedOptions = {}
    ): Promise<AcquisitionBatch | null> {
      const now = updatedAt ?? new Date().toISOString();
      await postgresQuery(
        `UPDATE acquisition_batches
            SET status = CASE WHEN status = 'validated' THEN 'committed' ELSE status END,
                accepted_count = COALESCE(accepted_count, 0) + $1,
                failed_count = COALESCE(failed_count, 0) + $2,
                updated_at = $3
          WHERE batch_id = (
            SELECT batch_id
              FROM acquisition_batches
             WHERE connector_instance_id = $4
               AND status IN ('validated', 'committed')
               ${batchId ? "AND batch_id = $5" : ""}
             ORDER BY created_at DESC, batch_id DESC
             LIMIT 1
          )`,
        [acceptedCount, failedCount, now, connectorInstanceId, ...(batchId ? [batchId] : [])]
      );
      if (batchId) return await this.get(batchId);
      const rows = await this.listByConnection(connectorInstanceId, { limit: 1 });
      return rows[0] ?? null;
    },
  };
}
