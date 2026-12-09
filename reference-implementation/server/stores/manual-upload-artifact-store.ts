// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import {
  type PersonScope,
  requirePersonScope,
  requireSystemScope,
  type SystemScope,
} from "../person-scope.ts";
import { postgresQuery } from "../postgres-storage.ts";

const DEFAULT_LIST_LIMIT = 20;
const VALID_STATUSES = new Set(["uploaded", "validating", "staged", "duplicate", "failed"]);
const REQUIRED_INSERT_FIELDS = [
  ["artifactId", "artifactId is required."],
  ["connectorId", "connectorId is required."],
  ["fileName", "fileName is required."],
  ["stagingPath", "stagingPath is required."],
] as const;

/** Raw `manual_upload_artifacts` row as returned by the storage backends. */
interface ManualUploadArtifactRow {
  acquisition_batch_id: string | null;
  artifact_id: string;
  artifact_sha256: string | null;
  connector_id: string;
  connector_instance_id: string | null;
  created_at: string;
  error_json: string | null;
  file_name: string;
  file_size_bytes: number | string | null;
  final_path: string | null;
  owner_epoch: string | null;
  owner_subject_id: string;
  staging_path: string;
  status: string;
  updated_at: string;
  validation_json: string | null;
}

/** Domain view of a manual-upload artifact (camelCase, JSON columns parsed). */
export interface ManualUploadArtifact {
  acquisitionBatchId: string | null;
  artifactId: string;
  artifactSha256: string | null;
  connectorId: string;
  connectorInstanceId: string | null;
  createdAt: string;
  error: unknown;
  fileName: string;
  fileSizeBytes: number;
  finalPath: string | null;
  ownerEpoch: string | null;
  ownerSubjectId: string;
  stagingPath: string;
  status: string;
  updatedAt: string;
  validation: unknown;
}

/** Caller-supplied insert record. */
export interface ManualUploadArtifactInsert {
  acquisitionBatchId?: string | null;
  artifactId: string;
  artifactSha256?: string | null;
  connectorId: string;
  connectorInstanceId?: string | null;
  createdAt?: string;
  error?: unknown;
  fileName: string;
  fileSizeBytes?: number | null;
  finalPath?: string | null;
  now?: string;
  ownerEpoch?: string | null;
  /** Optional echo of the scope's person; a different person is refused. The scope is the owner. */
  ownerSubjectId?: string;
  stagingPath: string;
  status?: string;
  updatedAt?: string;
  validation?: unknown;
}

/** Caller-supplied partial update. */
export interface ManualUploadArtifactPatch {
  acquisitionBatchId?: string | null;
  artifactSha256?: string | null;
  connectorInstanceId?: string | null;
  error?: unknown;
  fileSizeBytes?: number | null;
  finalPath?: string | null;
  status?: string | null;
  updatedAt?: string;
  validation?: unknown;
}

interface ListOptions {
  limit?: number;
}

/** Normalized insert payload (all columns resolved, JSON serialized). */
interface NormalizedInsert {
  acquisitionBatchId: string | null;
  artifactId: string;
  artifactSha256: string | null;
  connectorId: string;
  connectorInstanceId: string | null;
  createdAt: string;
  errorJson: string | null;
  fileName: string;
  fileSizeBytes: number;
  finalPath: string | null;
  ownerEpoch: string | null;
  ownerSubjectId: string;
  stagingPath: string;
  status: string;
  updatedAt: string;
  validationJson: string | null;
}

/** Normalized patch payload; JSON fields are `undefined` when not present. */
interface NormalizedPatch {
  acquisitionBatchId: string | null;
  artifactSha256: string | null;
  connectorInstanceId: string | null;
  errorJson: string | null | undefined;
  fileSizeBytes: number | null;
  finalPath: string | null;
  status: string | null;
  updatedAt: string;
  validationJson: string | null | undefined;
}

/** Statuses that represent in-flight work with no owning process once the
 *  server that started them has restarted -- see
 *  listInFlightNotOwnedByEpoch's doc comment. */
const IN_FLIGHT_STATUSES = ["uploaded", "validating"] as const;
const STAGING_EXPIRED_ERROR = JSON.stringify({
  code: "manual_upload_interrupted",
  message: "This upload expired. Choose the files again to retry.",
});

export interface SqliteManualUploadArtifactStore {
  claimExpiredStaging: (system: SystemScope, artifactId: string, cutoff: string, now: string) => boolean;
  claimStagedForSet: (scope: PersonScope, artifactId: string, ownerEpoch: string | null) => boolean;
  deleteInFlight: (scope: PersonScope, artifactId: string) => void;
  claimForSweep: (system: SystemScope, artifactId: string, currentEpoch: string | null, nowIso: string) => boolean;
  get: (scope: PersonScope, artifactId: string) => ManualUploadArtifact | null;
  getForSweep: (system: SystemScope, artifactId: string) => ManualUploadArtifact | null;
  insert: (scope: PersonScope, record: ManualUploadArtifactInsert) => ManualUploadArtifact | null;
  listByConnection: (
    scope: PersonScope,
    connectorInstanceId: string,
    opts?: ListOptions
  ) => (ManualUploadArtifact | null)[];
  listInFlightNotOwnedByEpoch: (system: SystemScope, currentEpoch: string | null) => ManualUploadArtifact[];
  update: (scope: PersonScope, artifactId: string, patch: ManualUploadArtifactPatch) => ManualUploadArtifact | null;
}

export interface PostgresManualUploadArtifactStore {
  claimExpiredStaging: (system: SystemScope, artifactId: string, cutoff: string, now: string) => Promise<boolean>;
  claimStagedForSet: (scope: PersonScope, artifactId: string, ownerEpoch: string | null) => Promise<boolean>;
  deleteInFlight: (scope: PersonScope, artifactId: string) => Promise<void>;
  claimForSweep: (
    system: SystemScope,
    artifactId: string,
    currentEpoch: string | null,
    nowIso: string
  ) => Promise<boolean>;
  get: (scope: PersonScope, artifactId: string) => Promise<ManualUploadArtifact | null>;
  getForSweep: (system: SystemScope, artifactId: string) => Promise<ManualUploadArtifact | null>;
  insert: (scope: PersonScope, record: ManualUploadArtifactInsert) => Promise<ManualUploadArtifact | null>;
  listByConnection: (
    scope: PersonScope,
    connectorInstanceId: string,
    opts?: ListOptions
  ) => Promise<(ManualUploadArtifact | null)[]>;
  listInFlightNotOwnedByEpoch: (system: SystemScope, currentEpoch: string | null) => Promise<ManualUploadArtifact[]>;
  update: (
    scope: PersonScope,
    artifactId: string,
    patch: ManualUploadArtifactPatch
  ) => Promise<ManualUploadArtifact | null>;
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

function stringifyJson(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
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

function mapRow(row: ManualUploadArtifactRow | null | undefined): ManualUploadArtifact | null {
  if (!row) {
    return null;
  }
  return {
    acquisitionBatchId: row.acquisition_batch_id,
    artifactId: row.artifact_id,
    artifactSha256: row.artifact_sha256,
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    createdAt: row.created_at,
    error: parseJson(row.error_json, null),
    fileName: row.file_name,
    fileSizeBytes: numberOrNull(row.file_size_bytes) ?? 0,
    finalPath: row.final_path,
    ownerEpoch: row.owner_epoch ?? null,
    ownerSubjectId: row.owner_subject_id,
    stagingPath: row.staging_path,
    status: row.status,
    updatedAt: row.updated_at,
    validation: parseJson(row.validation_json, null),
  };
}

function sqliteGetOne(sql: string, params: readonly (string | number | null)[] = []): ManualUploadArtifactRow | null {
  return [...iterateDynamicSqlAcknowledged<ManualUploadArtifactRow>(sql, params)][0] ?? null;
}

function sqliteList(sql: string, params: readonly (string | number | null)[] = []): ManualUploadArtifactRow[] {
  return [...iterateDynamicSqlAcknowledged<ManualUploadArtifactRow>(sql, params)];
}

function normalizeInsert(scope: PersonScope, record: ManualUploadArtifactInsert): NormalizedInsert {
  const { personId } = requirePersonScope(scope);
  if (record.ownerSubjectId !== undefined && record.ownerSubjectId !== personId) {
    throw new Error("ownerSubjectId does not match the person scope.");
  }
  for (const [fieldName, message] of REQUIRED_INSERT_FIELDS) {
    if (!record[fieldName]) {
      throw new Error(message);
    }
  }
  if (!VALID_STATUSES.has(record.status ?? "uploaded")) {
    throw new Error(`Invalid manual upload artifact status '${record.status}'.`);
  }
  const normalizedRecord = { ...record };
  normalizedRecord.connectorInstanceId ??= null;
  normalizedRecord.finalPath ??= null;
  normalizedRecord.fileSizeBytes ??= 0;
  normalizedRecord.artifactSha256 ??= null;
  normalizedRecord.status ??= "uploaded";
  normalizedRecord.acquisitionBatchId ??= null;
  normalizedRecord.ownerEpoch ??= null;
  normalizedRecord.now ??= new Date().toISOString();
  normalizedRecord.createdAt ??= normalizedRecord.now;
  normalizedRecord.updatedAt ??= normalizedRecord.now;
  return {
    acquisitionBatchId: normalizedRecord.acquisitionBatchId,
    artifactId: normalizedRecord.artifactId,
    artifactSha256: normalizedRecord.artifactSha256,
    connectorId: normalizedRecord.connectorId,
    connectorInstanceId: normalizedRecord.connectorInstanceId,
    createdAt: normalizedRecord.createdAt,
    errorJson: stringifyJson(normalizedRecord.error),
    fileName: normalizedRecord.fileName,
    fileSizeBytes: normalizedRecord.fileSizeBytes,
    finalPath: normalizedRecord.finalPath,
    ownerEpoch: normalizedRecord.ownerEpoch,
    ownerSubjectId: personId,
    stagingPath: normalizedRecord.stagingPath,
    status: normalizedRecord.status,
    updatedAt: normalizedRecord.updatedAt,
    validationJson: stringifyJson(normalizedRecord.validation),
  };
}

function normalizePatch(patch: ManualUploadArtifactPatch): NormalizedPatch {
  if (patch.status !== null && patch.status !== undefined && !VALID_STATUSES.has(patch.status)) {
    throw new Error(`Invalid manual upload artifact status '${patch.status}'.`);
  }
  return {
    acquisitionBatchId: patch.acquisitionBatchId ?? null,
    artifactSha256: patch.artifactSha256 ?? null,
    connectorInstanceId: patch.connectorInstanceId ?? null,
    errorJson: Object.hasOwn(patch, "error") ? stringifyJson(patch.error) : undefined,
    fileSizeBytes: patch.fileSizeBytes ?? null,
    finalPath: patch.finalPath ?? null,
    status: patch.status ?? null,
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
    validationJson: Object.hasOwn(patch, "validation") ? stringifyJson(patch.validation) : undefined,
  };
}

/** SQL fragment + bound params for "this row is NOT owned by the current
 *  boot epoch", i.e. no live process can still be working on it.
 *
 *  SQLite has no `IS DISTINCT FROM`, and plain `owner_epoch <> ?` evaluates
 *  to NULL (never true) both when the column is NULL and when the bound
 *  parameter is NULL -- so each nullable side is spelled out explicitly.
 *  When `currentEpoch` is null there is no live owner to protect at all, so
 *  every in-flight row qualifies. */
function sqliteNotOwnedByEpoch(currentEpoch: string | null): {
  params: readonly (string | number | null)[];
  sql: string;
} {
  if (currentEpoch === null) {
    return { params: [], sql: "1 = 1" };
  }
  return { params: [currentEpoch], sql: "(owner_epoch IS NULL OR owner_epoch <> ?)" };
}

/** Postgres counterpart of `sqliteNotOwnedByEpoch`. `IS DISTINCT FROM` is
 *  null-safe on both sides, so one form covers every case: with a NULL
 *  parameter it reduces to `owner_epoch IS NOT NULL`, which would wrongly
 *  spare legacy NULL rows -- hence the same explicit "no current epoch means
 *  everything qualifies" branch as SQLite. */
function postgresNotOwnedByEpoch(
  currentEpoch: string | null,
  placeholder: string
): { params: readonly (string | number | null)[]; sql: string } {
  if (currentEpoch === null) {
    return { params: [], sql: "TRUE" };
  }
  return {
    params: [currentEpoch],
    sql: `(owner_epoch IS NULL OR owner_epoch IS DISTINCT FROM ${placeholder})`,
  };
}

export function createSqliteManualUploadArtifactStore(): SqliteManualUploadArtifactStore {
  return {
    claimExpiredStaging(system: SystemScope, artifactId: string, cutoff: string, now: string): boolean {
      requireSystemScope(system);
      // REVIEWED-DYNAMIC: Expiry and publication compete for the same staged row.
      return (
        execDynamicSqlAcknowledged(
          `UPDATE manual_upload_artifacts SET status = 'failed', updated_at = ?, error_json = ?
          WHERE artifact_id = ? AND status = 'staged' AND final_path IS NULL AND updated_at <= ?`,
          [now, STAGING_EXPIRED_ERROR, artifactId, cutoff]
        ).changes > 0
      );
    },
    deleteInFlight(scope: PersonScope, artifactId: string): void {
      const { personId } = requirePersonScope(scope);
      // REVIEWED-DYNAMIC: Drop an unpublished request's temporary claim after discarding its bytes.
      execDynamicSqlAcknowledged(
        "DELETE FROM manual_upload_artifacts WHERE artifact_id = ? AND owner_subject_id = ? AND status IN ('uploaded', 'validating')",
        [artifactId, personId]
      );
    },
    claimStagedForSet(scope: PersonScope, artifactId: string, ownerEpoch: string | null): boolean {
      const { personId } = requirePersonScope(scope);
      // REVIEWED-DYNAMIC: this compare-and-set protects the bytes backing a staged file.
      return (
        execDynamicSqlAcknowledged(
          "UPDATE manual_upload_artifacts SET status = 'validating', owner_epoch = ? WHERE artifact_id = ? AND owner_subject_id = ? AND status = 'staged' AND final_path IS NULL",
          [ownerEpoch, artifactId, personId]
        ).changes > 0
      );
    },
    claimForSweep(system: SystemScope, artifactId: string, currentEpoch: string | null, nowIso: string): boolean {
      requireSystemScope(system);
      const guard = sqliteNotOwnedByEpoch(currentEpoch);
      const result = execDynamicSqlAcknowledged(
        `UPDATE manual_upload_artifacts
            SET status = 'validating',
                updated_at = ?,
                owner_epoch = ?
          WHERE artifact_id = ?
            AND status IN (${IN_FLIGHT_STATUSES.map(() => "?").join(", ")})
            AND ${guard.sql}`,
        [nowIso, currentEpoch, artifactId, ...IN_FLIGHT_STATUSES, ...guard.params]
      );
      return result.changes > 0;
    },
    get(scope: PersonScope, artifactId: string): ManualUploadArtifact | null {
      const { personId } = requirePersonScope(scope);
      return mapRow(
        sqliteGetOne("SELECT * FROM manual_upload_artifacts WHERE artifact_id = ? AND owner_subject_id = ? LIMIT 1", [
          artifactId,
          personId,
        ])
      );
    },
    getForSweep(system: SystemScope, artifactId: string): ManualUploadArtifact | null {
      requireSystemScope(system);
      return mapRow(sqliteGetOne("SELECT * FROM manual_upload_artifacts WHERE artifact_id = ? LIMIT 1", [artifactId]));
    },
    insert(scope: PersonScope, record: ManualUploadArtifactInsert): ManualUploadArtifact | null {
      const row = normalizeInsert(scope, record);
      execDynamicSqlAcknowledged(
        `INSERT INTO manual_upload_artifacts(
           artifact_id, owner_subject_id, connector_id, connector_instance_id,
           file_name, staging_path, final_path, file_size_bytes, artifact_sha256,
           status, acquisition_batch_id, validation_json, error_json,
           created_at, updated_at, owner_epoch
         )
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO UPDATE SET
           status = excluded.status,
           file_size_bytes = excluded.file_size_bytes,
           artifact_sha256 = excluded.artifact_sha256,
           updated_at = excluded.updated_at,
           owner_epoch = excluded.owner_epoch
         WHERE manual_upload_artifacts.owner_subject_id = excluded.owner_subject_id`,
        [
          row.artifactId,
          row.ownerSubjectId,
          row.connectorId,
          row.connectorInstanceId,
          row.fileName,
          row.stagingPath,
          row.finalPath,
          row.fileSizeBytes,
          row.artifactSha256,
          row.status,
          row.acquisitionBatchId,
          row.validationJson,
          row.errorJson,
          row.createdAt,
          row.updatedAt,
          row.ownerEpoch,
        ]
      );
      return this.get(scope, row.artifactId);
    },

    listByConnection(
      scope: PersonScope,
      connectorInstanceId: string,
      { limit = DEFAULT_LIST_LIMIT }: ListOptions = {}
    ): (ManualUploadArtifact | null)[] {
      const { personId } = requirePersonScope(scope);
      const rows = sqliteList(
        `SELECT *
           FROM manual_upload_artifacts
          WHERE connector_instance_id = ?
            AND owner_subject_id = ?
          ORDER BY created_at DESC, artifact_id DESC
          LIMIT ?`,
        [connectorInstanceId, personId, limit]
      );
      return rows.map(mapRow);
    },

    listInFlightNotOwnedByEpoch(system: SystemScope, currentEpoch: string | null): ManualUploadArtifact[] {
      requireSystemScope(system);
      const guard = sqliteNotOwnedByEpoch(currentEpoch);
      const rows = sqliteList(
        `SELECT *
           FROM manual_upload_artifacts
          WHERE status IN (${IN_FLIGHT_STATUSES.map(() => "?").join(", ")})
            AND ${guard.sql}
          ORDER BY updated_at ASC`,
        [...IN_FLIGHT_STATUSES, ...guard.params]
      );
      return rows.map(mapRow).filter((row): row is ManualUploadArtifact => row !== null);
    },

    update(scope: PersonScope, artifactId: string, patch: ManualUploadArtifactPatch): ManualUploadArtifact | null {
      const { personId } = requirePersonScope(scope);
      const next = normalizePatch(patch);
      execDynamicSqlAcknowledged(
        `UPDATE manual_upload_artifacts
            SET status = COALESCE(?, status),
                connector_instance_id = COALESCE(?, connector_instance_id),
                final_path = COALESCE(?, final_path),
                file_size_bytes = COALESCE(?, file_size_bytes),
                artifact_sha256 = COALESCE(?, artifact_sha256),
                acquisition_batch_id = COALESCE(?, acquisition_batch_id),
                validation_json = CASE WHEN ? THEN ? ELSE validation_json END,
                error_json = CASE WHEN ? THEN ? ELSE error_json END,
                updated_at = ?
          WHERE artifact_id = ?
            AND owner_subject_id = ?`,
        [
          next.status,
          next.connectorInstanceId,
          next.finalPath,
          next.fileSizeBytes,
          next.artifactSha256,
          next.acquisitionBatchId,
          next.validationJson === undefined ? 0 : 1,
          next.validationJson ?? null,
          next.errorJson === undefined ? 0 : 1,
          next.errorJson ?? null,
          next.updatedAt,
          artifactId,
          personId,
        ]
      );
      return this.get(scope, artifactId);
    },
  };
}

export function createPostgresManualUploadArtifactStore(): PostgresManualUploadArtifactStore {
  return {
    async claimExpiredStaging(system: SystemScope, artifactId: string, cutoff: string, now: string): Promise<boolean> {
      requireSystemScope(system);
      const result = await postgresQuery(
        `UPDATE manual_upload_artifacts SET status = 'failed', updated_at = $1, error_json = $2::jsonb
          WHERE artifact_id = $3 AND status = 'staged' AND final_path IS NULL AND updated_at <= $4`,
        [now, STAGING_EXPIRED_ERROR, artifactId, cutoff]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async deleteInFlight(scope: PersonScope, artifactId: string): Promise<void> {
      const { personId } = requirePersonScope(scope);
      await postgresQuery(
        "DELETE FROM manual_upload_artifacts WHERE artifact_id = $1 AND owner_subject_id = $2 AND status IN ('uploaded', 'validating')",
        [artifactId, personId]
      );
    },
    async claimStagedForSet(scope: PersonScope, artifactId: string, ownerEpoch: string | null): Promise<boolean> {
      const { personId } = requirePersonScope(scope);
      const result = await postgresQuery(
        "UPDATE manual_upload_artifacts SET status = 'validating', owner_epoch = $1 WHERE artifact_id = $2 AND owner_subject_id = $3 AND status = 'staged' AND final_path IS NULL",
        [ownerEpoch, artifactId, personId]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async claimForSweep(
      system: SystemScope,
      artifactId: string,
      currentEpoch: string | null,
      nowIso: string
    ): Promise<boolean> {
      requireSystemScope(system);
      const placeholders = IN_FLIGHT_STATUSES.map((_, i) => `$${i + 4}`).join(", ");
      const guard = postgresNotOwnedByEpoch(currentEpoch, `$${IN_FLIGHT_STATUSES.length + 4}`);
      const result = await postgresQuery(
        `UPDATE manual_upload_artifacts
            SET status = 'validating',
                updated_at = $1,
                owner_epoch = $2
          WHERE artifact_id = $3
            AND status IN (${placeholders})
            AND ${guard.sql}`,
        [nowIso, currentEpoch, artifactId, ...IN_FLIGHT_STATUSES, ...guard.params]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async get(scope: PersonScope, artifactId: string): Promise<ManualUploadArtifact | null> {
      const { personId } = requirePersonScope(scope);
      const result = await postgresQuery<ManualUploadArtifactRow>(
        "SELECT * FROM manual_upload_artifacts WHERE artifact_id = $1 AND owner_subject_id = $2 LIMIT 1",
        [artifactId, personId]
      );
      return mapRow(result.rows[0]);
    },
    async getForSweep(system: SystemScope, artifactId: string): Promise<ManualUploadArtifact | null> {
      requireSystemScope(system);
      const result = await postgresQuery<ManualUploadArtifactRow>(
        "SELECT * FROM manual_upload_artifacts WHERE artifact_id = $1 LIMIT 1",
        [artifactId]
      );
      return mapRow(result.rows[0]);
    },
    async insert(scope: PersonScope, record: ManualUploadArtifactInsert): Promise<ManualUploadArtifact | null> {
      const row = normalizeInsert(scope, record);
      await postgresQuery(
        `INSERT INTO manual_upload_artifacts(
           artifact_id, owner_subject_id, connector_id, connector_instance_id,
           file_name, staging_path, final_path, file_size_bytes, artifact_sha256,
           status, acquisition_batch_id, validation_json, error_json,
           created_at, updated_at, owner_epoch
         )
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16)
         ON CONFLICT(artifact_id) DO UPDATE SET
           status = EXCLUDED.status,
           file_size_bytes = EXCLUDED.file_size_bytes,
           artifact_sha256 = EXCLUDED.artifact_sha256,
           updated_at = EXCLUDED.updated_at,
           owner_epoch = EXCLUDED.owner_epoch
         WHERE manual_upload_artifacts.owner_subject_id = EXCLUDED.owner_subject_id`,
        [
          row.artifactId,
          row.ownerSubjectId,
          row.connectorId,
          row.connectorInstanceId,
          row.fileName,
          row.stagingPath,
          row.finalPath,
          row.fileSizeBytes,
          row.artifactSha256,
          row.status,
          row.acquisitionBatchId,
          row.validationJson,
          row.errorJson,
          row.createdAt,
          row.updatedAt,
          row.ownerEpoch,
        ]
      );
      return await this.get(scope, row.artifactId);
    },

    async listByConnection(
      scope: PersonScope,
      connectorInstanceId: string,
      { limit = DEFAULT_LIST_LIMIT }: ListOptions = {}
    ): Promise<(ManualUploadArtifact | null)[]> {
      const { personId } = requirePersonScope(scope);
      const result = await postgresQuery<ManualUploadArtifactRow>(
        `SELECT *
           FROM manual_upload_artifacts
          WHERE connector_instance_id = $1
            AND owner_subject_id = $2
          ORDER BY created_at DESC, artifact_id DESC
          LIMIT $3`,
        [connectorInstanceId, personId, limit]
      );
      return result.rows.map(mapRow);
    },

    async listInFlightNotOwnedByEpoch(system: SystemScope, currentEpoch: string | null): Promise<ManualUploadArtifact[]> {
      requireSystemScope(system);
      const placeholders = IN_FLIGHT_STATUSES.map((_, i) => `$${i + 1}`).join(", ");
      const guard = postgresNotOwnedByEpoch(currentEpoch, `$${IN_FLIGHT_STATUSES.length + 1}`);
      const result = await postgresQuery<ManualUploadArtifactRow>(
        `SELECT *
           FROM manual_upload_artifacts
          WHERE status IN (${placeholders})
            AND ${guard.sql}
          ORDER BY updated_at ASC`,
        [...IN_FLIGHT_STATUSES, ...guard.params]
      );
      return result.rows.map(mapRow).filter((row): row is ManualUploadArtifact => row !== null);
    },

    async update(
      scope: PersonScope,
      artifactId: string,
      patch: ManualUploadArtifactPatch
    ): Promise<ManualUploadArtifact | null> {
      const { personId } = requirePersonScope(scope);
      const next = normalizePatch(patch);
      await postgresQuery(
        `UPDATE manual_upload_artifacts
            SET status = COALESCE($1, status),
                connector_instance_id = COALESCE($2, connector_instance_id),
                final_path = COALESCE($3, final_path),
                file_size_bytes = COALESCE($4, file_size_bytes),
                artifact_sha256 = COALESCE($5, artifact_sha256),
                acquisition_batch_id = COALESCE($6, acquisition_batch_id),
                validation_json = CASE WHEN $7 THEN $8::jsonb ELSE validation_json END,
                error_json = CASE WHEN $9 THEN $10::jsonb ELSE error_json END,
                updated_at = $11
          WHERE artifact_id = $12
            AND owner_subject_id = $13`,
        [
          next.status,
          next.connectorInstanceId,
          next.finalPath,
          next.fileSizeBytes,
          next.artifactSha256,
          next.acquisitionBatchId,
          next.validationJson !== undefined,
          next.validationJson ?? null,
          next.errorJson !== undefined,
          next.errorJson ?? null,
          next.updatedAt,
          artifactId,
          personId,
        ]
      );
      return await this.get(scope, artifactId);
    },
  };
}
