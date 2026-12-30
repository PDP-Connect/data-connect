// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { normalizeSourceReadingDiagnostics } from "../../runtime/source-reading-health.ts";
import { createHash } from "node:crypto";
import {
  allowUnboundedReadAcknowledged,
  type BindValue,
  exec,
  getMany,
  getOne,
  referenceQueries,
  writeTransaction,
} from "../../lib/db.ts";
import { isNullish } from "../../lib/nullish.ts";
import { getDb } from "../db.ts";
import { fingerprintDeviceAttemptManifest } from "../device-ingest-attempt-context.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import type { StateWriteClaim } from "./connector-state-store.ts";
import {
  getStorageBackendKind,
  isPostgresStorageBackend,
  postgresQuery,
  postgresStoreOperations,
  type PostgresTransactionClient as StoreClient,
} from "../postgres-storage.ts";
import {
  type CollectionRevisionEventInput,
  requirePostgresCollectionRevisionInTransaction,
  requireSqliteCollectionRevisionInTransaction,
} from "./collection-revision-store.ts";

/** A raw database row (column-keyed) crossing the untyped storage boundary. */
// biome-ignore lint/suspicious/noExplicitAny: raw db.js/postgres rows are untyped at this boundary.
type Row = Record<string, any>;

// Design D6 (fix-enroll-stable-binding-identity-key), extended by D7
// (fix-enroll-source-kind-identity-gap) to include sourceKind in the lock
// material. Distinct namespace prefix from
// connector-instance-write-coordinator.ts's advisoryKey — this locks the
// enrollment BINDING decision (which device identity a first enroll for
// this binding should resolve to), an entirely different resource than
// that module's per-connector-instance ingest writer-admission fence.
// Sharing a keyspace would risk accidental cross-fence coupling; a distinct
// prefix makes collision cryptographically negligible even if the same
// (owner, connector, sourceKind, binding) string ever collided with a
// connector_instance_id, which it structurally cannot (different id
// shapes). sourceKind is part of the hash input (not just the SQL
// predicate) so two enrollments sharing owner+connector+binding but
// resolving to different source kinds serialize on DISTINCT lock keys —
// each kind's identity decision is independent, never blocked by or
// racing against the other's.
function advisoryEnrollmentBindingKey(
  ownerSubjectId: string,
  connectorId: string,
  sourceKind: string,
  localBindingId: string
): string {
  const bytes = createHash("sha256")
    .update("pdpp:enrollment-binding-identity:v1:\0")
    .update(`${ownerSubjectId}\n${connectorId}\n${sourceKind}\n${localBindingId}`)
    .digest();
  return bytes.readBigInt64BE(0).toString();
}

// A used credential fences an in-flight request before it can persist any data.
const UNUSED_DEVICE = `d.last_heartbeat_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM device_ingest_credentials c WHERE c.device_id = d.device_id AND c.last_used_at IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM device_source_instances s WHERE s.device_id = d.device_id AND s.last_heartbeat_at IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM device_ingest_batch_outcomes b WHERE b.device_id = d.device_id
  )`;

export class DeviceBatchConflictError extends Error {
  code: string;
  deviceId: string;
  batchId: string;
  existingBodyHash: string;
  bodyHash: string;

  constructor({
    deviceId,
    batchId,
    existingBodyHash,
    bodyHash,
  }: {
    deviceId: string;
    batchId: string;
    existingBodyHash: string;
    bodyHash: string;
  }) {
    super(`Device batch '${batchId}' for '${deviceId}' already exists with a different body hash.`);
    this.name = "DeviceBatchConflictError";
    this.code = "DEVICE_BATCH_CONFLICT";
    this.deviceId = deviceId;
    this.batchId = batchId;
    this.existingBodyHash = existingBodyHash;
    this.bodyHash = bodyHash;
  }
}

function parseJson(value: unknown, fallback: unknown = null): unknown {
  if (isNullish(value)) {
    return fallback;
  }
  if (typeof value === "string") {
    return JSON.parse(value);
  }
  return value;
}

/**
 * Positions in the list of records that a device sent as one batch. `refused`: not usable under the manifest of the
 * present attempt, so the prefix does not count them. `saved`: an attempt before the last restart had saved them.
 */
export interface DeviceBatchPositions {
  readonly refused: readonly number[];
  readonly saved: readonly number[];
}

type RefreshedAttempt = Parameters<typeof restartedReservation>[1];

/** Null when both lists are empty: nearly every batch. */
function serializePositions({ refused, saved }: DeviceBatchPositions): string | null {
  return refused.length === 0 && saved.length === 0 ? null : JSON.stringify({ refused, saved });
}

/**
 * Where a batch goes on when its attempt facts changed. While the usable records are the same ones, the prefix stays.
 * Otherwise it counts from 0, and the records it counted are remembered as saved, so the restart does not write back
 * one that its owner has cleared since. A row of an earlier version does not say which records it refused: its prefix
 * then stays only under the same manifest, and what it saved is not known.
 */
export function restartedReservation(
  existing: { durablePrefixCount: number; manifestFingerprint: string; recordCount: number; recordPositions: DeviceBatchPositions | null },
  next: { manifestFingerprint: string; recordCount: number; refusedPositions: readonly number[]; submittedCount: number }
): { positions: DeviceBatchPositions; prefix: number } {
  const refused = [...next.refusedPositions];
  const saved = existing.recordPositions?.saved ?? [];
  const refusedBefore =
    existing.recordPositions?.refused ?? (existing.recordCount === next.submittedCount ? [] : null);
  const sameRecords = refusedBefore
    ? refusedBefore.length === refused.length && refusedBefore.every((position, index) => position === refused[index])
    : existing.recordCount === next.recordCount && existing.manifestFingerprint === next.manifestFingerprint;
  if (sameRecords) {
    return { positions: { refused, saved }, prefix: existing.durablePrefixCount };
  }
  const refusedSet = new Set(refusedBefore);
  const counted = refusedBefore
    ? Array.from({ length: next.submittedCount }, (_, position) => position)
        .filter((position) => !refusedSet.has(position))
        .slice(0, existing.durablePrefixCount)
    : [];
  return {
    positions: { refused, saved: [...new Set([...saved, ...counted])].sort((left, right) => left - right) },
    prefix: 0,
  };
}

function mapOutcome(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  return {
    acceptedAt: row.accepted_at ?? null,
    batchId: row.batch_id,
    batchSeq: Number(row.batch_seq),
    bodyHash: row.body_hash,
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    createdAt: row.created_at,
    deviceId: row.device_id,
    durablePrefixCount: Number(row.durable_prefix_count ?? 0),
    httpStatus: row.http_status,
    manifestFingerprint: row.manifest_fingerprint ?? "",
    recordCount: Number(row.record_count ?? 0),
    recordPositions: parseJson(row.record_positions_json, null) as DeviceBatchPositions | null,
    response: parseJson(row.response_json, null),
    semanticCapabilityIdentity: row.semantic_capability_identity ?? "",
    sourceInstanceId: row.source_instance_id,
    status: row.status,
  };
}

function mapDevice(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  return {
    agentVersion: row.agent_version,
    // null when this device enrolled before the X-PDPP-Collector-Protocol
    // header was required; consumers must report that as legacy_unknown
    // rather than assume current compatibility.
    collectorProtocolVersion: row.collector_protocol_version ?? null,
    createdAt: row.created_at,
    deviceId: row.device_id,
    displayName: row.display_name,
    lastError: parseJson(row.last_error_json, null),
    lastHeartbeatAt: row.last_heartbeat_at,
    ownerSubjectId: row.owner_subject_id,
    revokedAt: row.revoked_at,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

function mapCredential(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  return {
    createdAt: row.created_at,
    credentialId: row.credential_id,
    deviceId: row.device_id,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    status: row.status,
    tokenHash: row.token_hash,
  };
}

function mapEnrollment(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  return {
    codeHash: row.code_hash,
    // The scope an owner declared while minting this code, staged here
    // because no connection (and so no connector_state row) exists yet to
    // hold it — see local-collection-scope.ts for why the materialized home
    // is a reserved connector_state key rather than a column of its own.
    collectionScope: parseJson(row.collection_scope_json, null) as { since?: string; source_roots?: string[] } | null,
    connectorId: row.connector_id,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
    deviceId: row.device_id,
    displayName: row.display_name,
    enrollmentCodeId: row.enrollment_code_id,
    expiresAt: row.expires_at,
    // This key selects the source on first enrollment and retry. It is never a display name.
    localBindingId: row.local_binding_id,
    ownerSubjectId: row.owner_subject_id,
    revokedAt: row.revoked_at,
    status: row.status,
  };
}

function mapSourceInstance(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  return {
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id ?? null,
    createdAt: row.created_at,
    deviceId: row.device_id,
    displayName: row.display_name,
    lastError: parseJson(row.last_error_json, null),
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    lastHeartbeatStatus: row.last_heartbeat_status ?? null,
    localBindingId: row.local_binding_id,
    manifestGeneration: isNullish(row.manifest_generation) ? null : Number(row.manifest_generation),
    outboxDiagnostics: parseJson(row.outbox_diagnostics_json, null),
    recordsPending: isNullish(row.records_pending) ? null : Number(row.records_pending),
    revokedAt: row.revoked_at,
    sourceInstanceId: row.source_instance_id,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

function mapSourceInstanceHeartbeatRow(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  return {
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id ?? null,
    deviceId: row.device_id,
    deviceName: row.device_display_name ?? null,
    deviceRevokedAt: row.device_revoked_at ?? null,
    deviceStatus: row.device_status,
    lastError: parseJson(row.last_error_json, null),
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    lastHeartbeatStatus: row.last_heartbeat_status ?? null,
    lastIngestAt: row.last_ingest_at ?? null,
    manifestGeneration: isNullish(row.manifest_generation) ? null : Number(row.manifest_generation),
    outboxDiagnostics: parseJson(row.outbox_diagnostics_json, null),
    recordsPending: isNullish(row.records_pending) ? null : Number(row.records_pending),
    sourceInstanceId: row.source_instance_id,
    sourceStatus: row.source_status,
    updatedAt: row.updated_at ?? null,
  };
}

/**
 * Projection for the fleet-wide silence scan. Narrower than
 * `mapSourceInstanceHeartbeatRow` on purpose: the sweep only needs enough to
 * identify the instance, address an attention record to it, and name the
 * connector in owner-facing copy. It deliberately omits `last_error_json` and
 * the outbox diagnostics blob, because the silence class this feeds on has
 * neither — carrying them would invite a reader to believe an empty error field
 * means the collector is fine.
 */
function mapSilentSourceInstanceRow(row: Row | null | undefined) {
  if (!row) {
    return null;
  }
  if (typeof row.owner_subject_id !== "string" || row.owner_subject_id.length === 0) {
    return null;
  }
  return {
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id ?? null,
    deviceId: row.device_id,
    lastHeartbeatAt: row.last_heartbeat_at ?? null,
    lastHeartbeatStatus: row.last_heartbeat_status ?? null,
    ownerSubjectId: row.owner_subject_id,
    recordsPending: isNullish(row.records_pending) ? null : Number(row.records_pending),
    sourceInstanceId: row.source_instance_id,
    ...(row.episode_kind === "reading" ? {
      readingStop: { since: row.episode_at as string, reason: normalizeSourceReadingDiagnostics({ state: row.reading_state,
        state_since: row.reading_since, last_complete_read_at: row.complete_read_at, last_progress_at: row.read_progress_at })?.state ?? "blocked" },
      readingEvidence: { reading: { state: row.reading_state, state_since: row.reading_since,
        last_complete_read_at: row.complete_read_at, last_progress_at: row.read_progress_at }, lastIngestAt: row.last_ingest_at as string | null },
    } : {}),
    ...(typeof row.resolve_attention_id === "string" ? { resolveAttentionId: row.resolve_attention_id } : {}),
  };
}

/** One device source instance whose last check-in predates the silence cutoff. */
export type SilentSourceInstance = NonNullable<ReturnType<typeof mapSilentSourceInstanceRow>>;

export interface SilentSourceInstanceQuery {
  /** Rows to return at most. Clamped to the artifact's declared @max_rows. */
  readonly limit?: number | null;
  /** ISO instant; instances whose last heartbeat is at or before it are silent. */
  readonly silentBefore: string;
}

/**
 * Ceiling for one silence batch, equal to the `@max_rows` the query artifact
 * declares. Clamping here rather than trusting the caller keeps the SQLite
 * reader's overflow assertion unreachable: that reader throws when a result
 * exceeds `@max_rows`, and throwing is the wrong failure for the fleet-wide
 * outage this query is meant to survive.
 */
const SILENT_SOURCE_INSTANCE_MAX_ROWS = 2048;

function clampSilentLimit(limit: number | null | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) {
    return SILENT_SOURCE_INSTANCE_MAX_ROWS;
  }
  return Math.min(Math.floor(limit), SILENT_SOURCE_INSTANCE_MAX_ROWS);
}

const HEARTBEAT_STATUS_VALUES = new Set(["starting", "healthy", "retrying", "blocked", "stopped"]);

/**
 * Read device heartbeat/outbox evidence for an exact page of connection
 * instances. This deliberately does not accept connector ids: siblings may
 * share a catalog connector while having independent device evidence.
 */
export async function listSourceInstanceHeartbeatsByConnectionIds(connectorInstanceIds: readonly string[]) {
  const ids = [...new Set(connectorInstanceIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) {
    return new Map<string, ReturnType<typeof mapSourceInstanceHeartbeatRow>[]>();
  }
  const rows: Row[] = [];
  const select = `SELECT dsi.source_instance_id, dsi.device_id, dsi.connector_id, dsi.connector_instance_id,
                         dsi.status AS source_status, dsi.last_error_json, dsi.last_heartbeat_at,
                         dsi.last_heartbeat_status, dsi.records_pending, dsi.outbox_diagnostics_json,
                         dsi.manifest_generation, dsi.updated_at, dio.last_ingest_at,
                         de.display_name AS device_display_name, de.status AS device_status, de.revoked_at AS device_revoked_at
                    FROM device_source_instances dsi
                    JOIN device_exporters de ON de.device_id = dsi.device_id`;
  // dio is scoped to dsi.device_id (via the requested connector_instance_id
  // page, same as the outer WHERE) rather than to
  // device_ingest_batch_outcomes.connector_instance_id directly: legacy rows
  // written through recordBatchOutcome's insert-batch-outcome path can carry
  // an empty-string connector_instance_id (see normalizeOutcome's `?? ""`),
  // so filtering the aggregate by that column would silently drop real
  // ingest history for those rows.
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<Row>(
      `${select}
                    LEFT JOIN (
                      SELECT device_id, source_instance_id, MAX(accepted_at) AS last_ingest_at
                        FROM device_ingest_batch_outcomes
                       WHERE status = 'accepted'
                         AND device_id IN (SELECT device_id FROM device_source_instances WHERE connector_instance_id = ANY($1::text[]))
                       GROUP BY device_id, source_instance_id
                    ) dio ON dio.device_id = dsi.device_id AND dio.source_instance_id = dsi.source_instance_id
       WHERE dsi.connector_instance_id = ANY($1::text[])
       ORDER BY dsi.connector_instance_id ASC, (dsi.last_heartbeat_at IS NULL), dsi.last_heartbeat_at DESC NULLS LAST, dsi.device_id ASC, dsi.source_instance_id ASC`,
      [ids]
    );
    rows.push(...result.rows);
  } else {
    for (let start = 0; start < ids.length; start += 900) {
      const chunk = ids.slice(start, start + 900);
      const placeholders = chunk.map(() => "?").join(", ");
      rows.push(
        ...(getDb()
          .prepare(
            `${select}
                    LEFT JOIN (
                      SELECT device_id, source_instance_id, MAX(accepted_at) AS last_ingest_at
                        FROM device_ingest_batch_outcomes
                       WHERE status = 'accepted'
                         AND device_id IN (SELECT device_id FROM device_source_instances WHERE connector_instance_id IN (${placeholders}))
                       GROUP BY device_id, source_instance_id
                    ) dio ON dio.device_id = dsi.device_id AND dio.source_instance_id = dsi.source_instance_id
             WHERE dsi.connector_instance_id IN (${placeholders})
             ORDER BY dsi.connector_instance_id ASC, (dsi.last_heartbeat_at IS NULL), dsi.last_heartbeat_at DESC, dsi.device_id ASC, dsi.source_instance_id ASC`
          )
          .all(...chunk, ...chunk) as Row[])
      );
    }
  }
  const result = new Map<string, ReturnType<typeof mapSourceInstanceHeartbeatRow>[]>();
  for (const row of rows) {
    const heartbeat = mapSourceInstanceHeartbeatRow(row);
    if (!heartbeat?.connectorInstanceId) {
      continue;
    }
    const values = result.get(heartbeat.connectorInstanceId) ?? [];
    values.push(heartbeat);
    result.set(heartbeat.connectorInstanceId, values);
  }
  return result;
}

function normalizeHeartbeatStatus(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return HEARTBEAT_STATUS_VALUES.has(value) ? value : null;
}

function normalizeRecordsPending(value: unknown): number | null {
  if (isNullish(value)) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const integer = Math.trunc(value);
  if (integer < 0) {
    return null;
  }
  return integer;
}

const OUTBOX_DIAGNOSTIC_COUNTS = Object.freeze([
  "backlog_open",
  "dead_letter",
  "leased",
  "pending",
  "retrying",
  "stale_leases",
  "succeeded",
  "total",
]);

function normalizeDiagnosticCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const integer = Math.trunc(value);
  if (integer < 0) {
    return null;
  }
  return integer;
}

function collectDiagnosticCounts(value: Record<string, unknown>): Record<string, number> {
  const normalized: Record<string, number> = {};
  for (const field of OUTBOX_DIAGNOSTIC_COUNTS) {
    const count = normalizeDiagnosticCount(value[field]);
    if (count !== null) {
      normalized[field] = count;
    }
  }
  return normalized;
}

const OUTBOX_DIAGNOSTIC_TIMESTAMPS = Object.freeze(["oldest_pending_at", "oldest_retrying_at"]);

function validTimestampField(value: Record<string, unknown>, field: string): string | null {
  const candidate = value[field];
  if (typeof candidate === "string" && candidate.length > 0) {
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) {
      return candidate;
    }
  }
  return null;
}

export function normalizeOutboxDiagnostics(value: unknown): Record<string, unknown> | null {
  if (isNullish(value) || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = collectDiagnosticCounts(record);
  for (const field of OUTBOX_DIAGNOSTIC_TIMESTAMPS) {
    const timestamp = validTimestampField(record, field);
    if (timestamp !== null) {
      normalized[field] = timestamp;
    }
  }
  const reading = normalizeSourceReadingDiagnostics(record.reading);
  if (reading) normalized.reading = reading;
  if (record.follows_settings === true) {
    normalized.follows_settings = true;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function serializeOutboxDiagnostics(value: unknown): string | null {
  const normalized = normalizeOutboxDiagnostics(value);
  return normalized === null ? null : JSON.stringify(normalized);
}

function normalizeOutcome(record: Row) {
  return {
    acceptedAt: record.acceptedAt ?? null,
    batchId: record.batchId,
    batchSeq: record.batchSeq ?? 0,
    bodyHash: record.bodyHash,
    connectorId: record.connectorId ?? "",
    connectorInstanceId: record.connectorInstanceId ?? "",
    createdAt: record.createdAt,
    deviceId: record.deviceId,
    durablePrefixCount: record.durablePrefixCount ?? 0,
    httpStatus: record.httpStatus ?? null,
    recordCount: record.recordCount ?? 0,
    responseJson: isNullish(record.response) ? null : JSON.stringify(record.response),
    sourceInstanceId: record.sourceInstanceId,
    status: record.status,
  };
}

function sameBatchIdentity(existing: Row, record: Row) {
  if (!(existing.connectorInstanceId || existing.connectorId)) {
    return existing.bodyHash === record.bodyHash && existing.sourceInstanceId === record.sourceInstanceId;
  }
  return (
    existing.bodyHash === record.bodyHash &&
    existing.sourceInstanceId === record.sourceInstanceId &&
    existing.connectorInstanceId === record.connectorInstanceId &&
    existing.connectorId === record.connectorId &&
    Number(existing.batchSeq) === Number(record.batchSeq)
  );
}

function replayOrConflict(existing: Row | null, record: Row) {
  if (!existing) {
    return null;
  }
  if (!sameBatchIdentity(existing, record)) {
    throw new DeviceBatchConflictError({
      batchId: record.batchId,
      bodyHash: record.bodyHash,
      deviceId: record.deviceId,
      existingBodyHash: existing.bodyHash,
    });
  }
  return existing;
}

function sqliteOutcomeRow(deviceId: string, batchId: string): Row | null {
  return getOne(referenceQueries.deviceExportersGetBatchOutcomeByBatch, [deviceId, batchId]) as Row | null;
}

function reservationIdentityBinds(record: Row): BindValue[] {
  return [
    record.deviceId,
    record.batchId,
    record.bodyHash,
    record.sourceInstanceId,
    record.connectorInstanceId,
    record.connectorId,
    record.batchSeq,
  ];
}

function currentSqliteManifestFingerprint(connectorId: string): string | null {
  const row = getOne(referenceQueries.authConnectorsGetManifestById, [connectorId]) as Row | null;
  if (!row?.manifest) {
    return null;
  }
  try {
    return fingerprintDeviceAttemptManifest(JSON.parse(row.manifest));
  } catch {
    return null;
  }
}

function retryableReservationError(message = "device ingest reservation cannot be accepted"): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = "device_ingest_retryable";
  return err;
}

// A durable batch record is an observed collection event: it takes the next
// collection revision in the record's own transaction, so no committed record
// can sit behind a coverage proof it postdates.
function batchRecordRevision(): CollectionRevisionEventInput {
  return { at: new Date().toISOString(), event: "batch_record" };
}

// The accepted transition is the batch's replay decision. It takes its
// revision in the same transaction.
function batchAcceptedRevision(record: Row): CollectionRevisionEventInput {
  return { at: record.acceptedAt ?? new Date().toISOString(), event: "batch_accepted" };
}

/** Advance the durable prefix and take the record's collection revision. Call on the record's open transaction. */
export function advanceSqliteDeviceIngestPrefix(record: Row, inputIndex: number): void {
  const result = exec(referenceQueries.deviceExportersAdvanceProcessingPrefix, [
    ...reservationIdentityBinds(record),
    inputIndex,
    record.manifestFingerprint,
  ]);
  if (result.changes !== 1) {
    const err = new Error("device ingest reservation prefix is no longer current");
    (err as Error & { code?: string }).code = "device_ingest_retryable";
    throw err;
  }
  requireSqliteCollectionRevisionInTransaction(getDb(), record.connectorInstanceId, batchRecordRevision());
}

interface PostgresTransactionClient {
  query: (sql: string, params: readonly unknown[]) => Promise<{ rowCount: number | null; rows: Row[] }>;
}

export async function advancePostgresDeviceIngestPrefix(
  client: PostgresTransactionClient,
  record: Row,
  inputIndex: number,
  count = 1
) {
  // An attempt under another manifest counts other records, so it may not move the prefix. Another server process can
  // have restarted the batch while this one was saving.
  const result = await client.query(
    `UPDATE device_ingest_batch_outcomes
        SET durable_prefix_count = durable_prefix_count + $9
      WHERE device_id = $1 AND batch_id = $2 AND body_hash = $3
        AND source_instance_id = $4 AND connector_instance_id = $5
        AND connector_id = $6 AND batch_seq = $7
        AND status = 'processing' AND durable_prefix_count = $8
        AND manifest_fingerprint = $10`,
    [...reservationIdentityBinds(record), inputIndex, count, record.manifestFingerprint]
  );
  if (result.rowCount !== 1) {
    const err = new Error("device ingest reservation prefix is no longer current");
    (err as Error & { code?: string }).code = "device_ingest_retryable";
    throw err;
  }
  // The record transaction already holds the connection row lock (its
  // admission check reads it FOR UPDATE), so this takes no new lock.
  await requirePostgresCollectionRevisionInTransaction(client, record.connectorInstanceId, batchRecordRevision());
}

const POSTGRES_CONSUME_ENROLLMENT_CODE = `UPDATE device_enrollment_codes SET status = 'consumed', device_id = $1, consumed_at = $2
         WHERE enrollment_code_id = $3 AND status = 'pending'`;

export async function lockPostgresEnrollmentCode(
  client: Parameters<StateWriteClaim["postgres"]>[0],
  person: PersonScope,
  enrollmentCodeId: string
): Promise<boolean> {
  const result = await client.query(
    "SELECT 1 FROM device_enrollment_codes WHERE enrollment_code_id = $1 AND owner_subject_id = $2 AND status = 'pending' FOR UPDATE",
    [enrollmentCodeId, requirePersonScope(person).personId]
  );
  return result.rowCount === 1;
}

/** Spends a code once, inside the transaction of what the code allows: only the winner's write counts. */
function enrollmentCodeClaim(enrollmentCodeId: string, deviceId: string, consumedAt: string): StateWriteClaim {
  const params = [deviceId, consumedAt, enrollmentCodeId];
  return {
    lockPostgres: (client, person) => lockPostgresEnrollmentCode(client, person, enrollmentCodeId),
    postgres: async (client) => (await client.query(POSTGRES_CONSUME_ENROLLMENT_CODE, params)).rowCount === 1,
    sqlite: () => exec(referenceQueries.deviceExportersConsumeEnrollmentCode, params).changes === 1,
  };
}

export function createSqliteDeviceExporterStore() {
  return {
    completeProcessingBatch(record: Row) {
      return writeTransaction(() => {
        const currentManifestFingerprint = currentSqliteManifestFingerprint(record.connectorId);
        const currentSemanticCapabilityIdentity = record.getCurrentSemanticCapabilityIdentity?.();
        if (
          currentManifestFingerprint !== record.manifestFingerprint ||
          currentSemanticCapabilityIdentity !== record.semanticCapabilityIdentity
        ) {
          throw retryableReservationError("device ingest attempt facts changed before acceptance");
        }
        const result = exec(referenceQueries.deviceExportersCompleteProcessingBatch, [
          record.acceptedAt,
          record.httpStatus,
          JSON.stringify(record.response),
          ...reservationIdentityBinds(record),
          record.manifestFingerprint,
          record.semanticCapabilityIdentity,
        ]);
        if (result.changes !== 1) {
          throw retryableReservationError();
        }
        requireSqliteCollectionRevisionInTransaction(
          getDb(),
          record.connectorInstanceId,
          batchAcceptedRevision(record)
        );
        return mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
      });
    },

    consumeEnrollmentCode(enrollmentCodeId: string, deviceId: string, consumedAt: string) {
      return enrollmentCodeClaim(enrollmentCodeId, deviceId, consumedAt).sqlite();
    },

    enrollmentCodeClaim,

    createCredential(record: Row) {
      exec(referenceQueries.deviceExportersInsertCredential, [
        record.credentialId,
        record.deviceId,
        record.tokenHash,
        record.status ?? "active",
        record.createdAt,
        record.lastUsedAt ?? null,
        record.revokedAt ?? null,
      ]);
    },
    createDevice(record: Row) {
      exec(referenceQueries.deviceExportersInsertDevice, [
        record.deviceId,
        record.ownerSubjectId,
        record.displayName,
        record.status ?? "active",
        record.agentVersion ?? null,
        record.collectorProtocolVersion ?? null,
        record.lastHeartbeatAt ?? null,
        record.lastError === undefined ? null : JSON.stringify(record.lastError),
        record.createdAt,
        record.updatedAt,
        record.revokedAt ?? null,
      ]);
    },

    createEnrollmentCode(record: Row) {
      exec(referenceQueries.deviceExportersInsertEnrollmentCode, [
        record.enrollmentCodeId,
        record.codeHash,
        record.ownerSubjectId,
        record.connectorId ?? "unknown",
        record.localBindingId ?? "default",
        record.displayName ?? null,
        record.deviceId ?? null,
        record.status ?? "pending",
        record.createdAt,
        record.expiresAt,
        record.consumedAt ?? null,
        record.revokedAt ?? null,
        record.collectionScope === undefined || record.collectionScope === null
          ? null
          : JSON.stringify(record.collectionScope),
      ]);
    },

    ensureProcessingBatch(record: Row) {
      const existing = mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
      const replay = replayOrConflict(existing, record);
      if (replay) {
        return replay;
      }
      try {
        exec(referenceQueries.deviceExportersInsertProcessingBatch, [
          ...reservationIdentityBinds(record),
          record.recordCount,
          record.manifestFingerprint,
          record.semanticCapabilityIdentity,
          serializePositions({ refused: record.refusedPositions, saved: [] }),
          record.createdAt,
        ]);
      } catch (err) {
        const raced = mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
        const replayed = replayOrConflict(raced, record);
        if (replayed) {
          return replayed;
        }
        throw err;
      }
      return mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
    },

    findCredentialByTokenHash(tokenHash: string) {
      return mapCredential(getOne(referenceQueries.deviceExportersGetCredentialByTokenHash, [tokenHash]));
    },

    findEnrollmentByCodeHash(codeHash: string) {
      return mapEnrollment(getOne(referenceQueries.deviceExportersGetEnrollmentByCodeHash, [codeHash]));
    },

    getBatchOutcome(deviceId: string, batchId: string) {
      return mapOutcome(sqliteOutcomeRow(deviceId, batchId));
    },

    getDevice(deviceId: string) {
      return mapDevice(getOne(referenceQueries.deviceExportersGetDevice, [deviceId]));
    },

    getSourceInstance(deviceId: string, sourceInstanceId: string) {
      return mapSourceInstance(getOne(referenceQueries.deviceExportersGetSourceInstance, [deviceId, sourceInstanceId]));
    },

    getSourceInstanceByBinding(deviceId: string, connectorId: string, localBindingId: string) {
      return mapSourceInstance(
        getOne(referenceQueries.deviceExportersGetSourceInstanceByBinding, [deviceId, connectorId, localBindingId])
      );
    },

    listBatchOutcomes({ deviceId = null, limit = 500 }: { deviceId?: string | null; limit?: number } = {}) {
      return getMany<Record<string, unknown>>(referenceQueries.deviceExportersListBatchOutcomes, [deviceId, deviceId], {
        limit,
      }).rows.map(mapOutcome);
    },

    listDevices(ownerSubjectId: string) {
      return allowUnboundedReadAcknowledged<Row>(referenceQueries.deviceExportersListDevices, [ownerSubjectId]).map(
        mapDevice
      );
    },

    /** Source instances of the person's own devices only. */
    listSourceInstancesForOwner(scope: PersonScope) {
      const { personId } = requirePersonScope(scope);
      return allowUnboundedReadAcknowledged<Row>(referenceQueries.deviceExportersListDevices, [personId]).flatMap(
        (device) =>
          allowUnboundedReadAcknowledged<Row>(referenceQueries.deviceExportersListSourceInstances, [
            device.device_id,
            device.device_id,
          ]).map(mapSourceInstance)
      );
    },

    /** Newest batch outcomes of the person's own devices only. */
    listBatchOutcomesForOwner(scope: PersonScope, { limit = 500 }: { limit?: number } = {}) {
      const { personId } = requirePersonScope(scope);
      return allowUnboundedReadAcknowledged<Row>(referenceQueries.deviceExportersListDevices, [personId])
        .flatMap((device) =>
          getMany<Record<string, unknown>>(
            referenceQueries.deviceExportersListBatchOutcomes,
            [device.device_id, device.device_id],
            { limit }
          ).rows.map(mapOutcome)
        )
        .sort((a, b) => String(b?.createdAt ?? "").localeCompare(String(a?.createdAt ?? "")))
        .slice(0, limit);
    },

    listSilentSourceInstances({ silentBefore, limit }: SilentSourceInstanceQuery): SilentSourceInstance[] {
      return allowUnboundedReadAcknowledged<Row>(referenceQueries.deviceExportersListSilentSourceInstances, [
        silentBefore,
        clampSilentLimit(limit),
      ])
        .map(mapSilentSourceInstanceRow)
        .filter((row): row is SilentSourceInstance => row !== null);
    },

    listSourceInstanceHeartbeatsByConnector(connectorId: string, options?: { connectorInstanceId?: string | null }) {
      const connectorInstanceId = options?.connectorInstanceId ?? null;
      return allowUnboundedReadAcknowledged<Row>(
        referenceQueries.deviceExportersListSourceInstanceHeartbeatsByConnector,
        [connectorId, connectorInstanceId, connectorInstanceId, connectorId, connectorInstanceId, connectorInstanceId]
      ).map(mapSourceInstanceHeartbeatRow);
    },

    listSourceInstances({ deviceId = null }: { deviceId?: string | null } = {}) {
      return allowUnboundedReadAcknowledged<Row>(referenceQueries.deviceExportersListSourceInstances, [
        deviceId,
        deviceId,
      ]).map(mapSourceInstance);
    },

    markCredentialUsed(credentialId: string, usedAt: string) {
      return exec(referenceQueries.deviceExportersMarkCredentialUsed, [usedAt, credentialId]).changes > 0;
    },

    markDeviceHeartbeat(deviceId: string, record: Row) {
      return exec(referenceQueries.deviceExportersUpdateDeviceHeartbeat, [
        record.receivedAt,
        record.receivedAt,
        record.agentVersion ?? null,
        record.lastError === undefined ? null : JSON.stringify(record.lastError),
        deviceId,
      ]).changes;
    },

    markSourceInstanceHeartbeat(deviceId: string, sourceInstanceId: string, record: Row) {
      const lastErrorJson =
        record.lastError === undefined || record.lastError === null ? null : JSON.stringify(record.lastError);
      const outboxDiagnosticsJson = serializeOutboxDiagnostics(record.outboxDiagnostics);
      return exec(referenceQueries.deviceExportersUpdateSourceInstanceHeartbeat, [
        record.receivedAt,
        lastErrorJson,
        lastErrorJson,
        outboxDiagnosticsJson,
        record.receivedAt,
        normalizeHeartbeatStatus(record.status),
        normalizeRecordsPending(record.recordsPending),
        outboxDiagnosticsJson,
        deviceId,
        sourceInstanceId,
      ]).changes;
    },

    recordBatchOutcome(record: Row) {
      const existing = mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
      const replay = replayOrConflict(existing, record);
      if (replay) {
        return { kind: "replayed", outcome: replay };
      }

      const normalized = normalizeOutcome(record);
      const acceptedCount = Number((record.response as Record<string, unknown> | null)?.accepted_record_count ?? 0);
      exec(referenceQueries.deviceExportersInsertBatchOutcome, [
        normalized.deviceId,
        normalized.batchId,
        normalized.bodyHash,
        normalized.sourceInstanceId,
        normalized.connectorInstanceId,
        normalized.connectorId,
        normalized.batchSeq,
        "accepted",
        normalized.httpStatus,
        normalized.responseJson,
        acceptedCount,
        acceptedCount,
        normalized.createdAt,
        normalized.createdAt,
      ]);
      return {
        kind: "created",
        outcome: mapOutcome({
          accepted_at: normalized.createdAt,
          batch_id: normalized.batchId,
          batch_seq: normalized.batchSeq,
          body_hash: normalized.bodyHash,
          connector_id: normalized.connectorId,
          connector_instance_id: normalized.connectorInstanceId,
          created_at: normalized.createdAt,
          device_id: normalized.deviceId,
          durable_prefix_count: acceptedCount,
          http_status: normalized.httpStatus,
          record_count: acceptedCount,
          response_json: normalized.responseJson,
          source_instance_id: normalized.sourceInstanceId,
          status: "accepted",
        }),
      };
    },

    refreshProcessingAttemptContext(record: Row) {
      return writeTransaction(() => {
        const existing = mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
        const next = existing && restartedReservation(existing, record as RefreshedAttempt);
        const result =
          next &&
          exec(referenceQueries.deviceExportersRefreshProcessingAttemptContext, [
            next.prefix,
            serializePositions(next.positions),
            record.recordCount,
            record.manifestFingerprint,
            record.semanticCapabilityIdentity,
            ...reservationIdentityBinds(record),
          ]);
        if (result?.changes !== 1) {
          throw retryableReservationError("device ingest reservation context is no longer current");
        }
        return mapOutcome(sqliteOutcomeRow(record.deviceId, record.batchId));
      });
    },

    // Design D6 (fix-enroll-stable-binding-identity-key), qualified by
    // sourceKind per D7 (fix-enroll-source-kind-identity-gap). See the
    // Postgres implementation's doc comment for the full contract (orphan
    // eligibility, fail-closed-on-ambiguity, why sourceKind is part of the
    // identity key). No explicit lock is needed here: better-sqlite3 is
    // synchronous and single-connection, so the lookup-then-create sequence
    // below cannot be interleaved by a concurrent request — Node's
    // single-threaded event loop cannot run another callback
    // mid-synchronous-execution, which is the actual property a lock would
    // otherwise need to provide.
    resolveOrCreateEnrollmentDevice(params: {
      ownerSubjectId: string;
      connectorId: string;
      sourceKind: string;
      localBindingId: string;
      candidateDeviceId: string;
      candidateSourceInstanceId: string;
      displayName: string;
      collectorProtocolVersion: string | null;
      now: string;
    }) {
      const orphans = allowUnboundedReadAcknowledged<{ device_id: string; source_instance_id: string }>(
        referenceQueries.deviceExportersFindOrphanedDeviceForBinding,
        [params.ownerSubjectId, params.connectorId, params.sourceKind, params.localBindingId]
      );
      if (orphans.length > 1) {
        throw new Error(
          `resolveOrCreateEnrollmentDevice: ambiguous orphan set (${orphans.length} candidates) for owner=${params.ownerSubjectId} connector=${params.connectorId} sourceKind=${params.sourceKind} binding=${params.localBindingId}; refusing to guess`
        );
      }
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const orphan = orphans[0];
      if (orphan) {
        return { adopted: true, deviceId: orphan.device_id, sourceInstanceId: orphan.source_instance_id };
      }
      exec(referenceQueries.deviceExportersInsertDevice, [
        params.candidateDeviceId,
        params.ownerSubjectId,
        params.displayName,
        "active",
        null,
        params.collectorProtocolVersion,
        null,
        null,
        params.now,
        params.now,
        null,
      ]);
      // Placeholder source-instance row (connector_instance_id NULL) in the
      // SAME synchronous call sequence as the device — see the Postgres
      // implementation's doc comment for why this matters even here (a
      // future refactor that made this async could otherwise reintroduce
      // the race this placeholder exists to prevent).
      exec(referenceQueries.deviceExportersUpsertSourceInstance, [
        params.candidateSourceInstanceId,
        params.candidateDeviceId,
        params.connectorId,
        null,
        params.localBindingId,
        params.sourceKind,
        params.displayName,
        "active",
        null,
        params.now,
        params.now,
        null,
      ]);
      return { adopted: false, deviceId: params.candidateDeviceId, sourceInstanceId: params.candidateSourceInstanceId };
    },

    revokeDevice(deviceId: string, revokedAt: string, onlyUnused = false) {
      return writeTransaction(() => {
        if (onlyUnused && !getDb().prepare(
          `SELECT 1 FROM device_exporters d WHERE d.device_id = ? AND d.status = 'active' AND ${UNUSED_DEVICE}`
        ).get(deviceId)) return false;
        exec(referenceQueries.deviceExportersRevokeDevice, [revokedAt, revokedAt, deviceId]);
        exec(referenceQueries.deviceExportersRevokeCredentialsForDevice, [revokedAt, deviceId]);
        // Cascade revoke to the local-collector source instances bound to this
        // device and, where safe, to the connector_instances those source
        // instances reference. Source instances are revoked first so the
        // connector_instance update can use NOT EXISTS to spare any
        // connector_instance still referenced by another device's non-revoked
        // source instance (stable-binding re-enrollment lane).
        exec(referenceQueries.deviceExportersRevokeSourceInstancesForDevice, [revokedAt, revokedAt, deviceId]);
        exec(referenceQueries.deviceExportersRevokeConnectorInstancesForDevice, [revokedAt, revokedAt, deviceId]);
        return true;
      });
    },

    revokeEnrollmentCode(enrollmentCodeId: string, revokedAt: string) {
      const result = exec(referenceQueries.deviceExportersRevokeEnrollmentCode, [revokedAt, enrollmentCodeId]);
      return result.changes === 1;
    },

    // Revoke every non-revoked credential for the device and install exactly one
    // fresh credential, so a re-enroll (idempotent-response retry) yields a
    // single current token and invalidates any previously issued token. See
    // decouple-device-enrollment-from-ingest-writer-admission design D2.
    rotateDeviceCredential(record: Row) {
      exec(referenceQueries.deviceExportersRevokeCredentialsForDevice, [record.rotatedAt, record.deviceId]);
      exec(referenceQueries.deviceExportersInsertCredential, [
        record.credentialId,
        record.deviceId,
        record.tokenHash,
        "active",
        record.createdAt,
        null,
        null,
      ]);
    },

    upsertSourceInstance(record: Row) {
      exec(referenceQueries.deviceExportersUpsertSourceInstance, [
        record.sourceInstanceId,
        record.deviceId,
        record.connectorId,
        record.connectorInstanceId ?? null,
        record.localBindingId,
        record.sourceKind ?? null,
        record.displayName ?? null,
        record.status ?? "active",
        record.lastError === undefined ? null : JSON.stringify(record.lastError),
        record.createdAt,
        record.updatedAt,
        record.revokedAt ?? null,
      ]);
    },
  };
}

export function createPostgresDeviceExporterStore(transaction?: StoreClient) {
  const { postgresQuery, withPostgresTransaction } = postgresStoreOperations(transaction);
  return {
    completeProcessingBatch(record: Row) {
      return withPostgresTransaction(async (client: PostgresTransactionClient) => {
        // The connector's row first: a change of its definition holds that row
        // and then locks the rows of its connections.
        const manifest = await client.query("SELECT manifest FROM connectors WHERE connector_id = $1 FOR SHARE", [
          record.connectorId,
        ]);
        // Then the collection revision. That locks the
        // connection row before the reservation row, the order every device
        // record transaction already uses.
        await requirePostgresCollectionRevisionInTransaction(
          client,
          record.connectorInstanceId,
          batchAcceptedRevision(record)
        );
        const reservation = await client.query(
          `SELECT manifest_fingerprint, semantic_capability_identity
             FROM device_ingest_batch_outcomes
            WHERE device_id = $1 AND batch_id = $2
            FOR UPDATE`,
          [record.deviceId, record.batchId]
        );
        if (reservation.rowCount !== 1) {
          throw retryableReservationError();
        }
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        const rawManifest = manifest.rows?.[0]?.manifest;
        const currentManifestFingerprint = isNullish(rawManifest)
          ? null
          : fingerprintDeviceAttemptManifest(rawManifest);
        const currentSemanticCapabilityIdentity = record.getCurrentSemanticCapabilityIdentity?.();
        if (
          currentManifestFingerprint !== record.manifestFingerprint ||
          currentSemanticCapabilityIdentity !== record.semanticCapabilityIdentity
        ) {
          throw retryableReservationError("device ingest attempt facts changed before acceptance");
        }
        const result = await client.query(
          `UPDATE device_ingest_batch_outcomes
              SET status = 'accepted', accepted_at = $1, http_status = $2, response_json = $3::jsonb
            WHERE device_id = $4 AND batch_id = $5 AND body_hash = $6
              AND source_instance_id = $7 AND connector_instance_id = $8
              AND connector_id = $9 AND batch_seq = $10
              AND manifest_fingerprint = $11 AND semantic_capability_identity = $12
              AND status = 'processing' AND durable_prefix_count = record_count`,
          [
            record.acceptedAt,
            record.httpStatus,
            JSON.stringify(record.response),
            ...reservationIdentityBinds(record),
            record.manifestFingerprint,
            record.semanticCapabilityIdentity,
          ]
        );
        if (result.rowCount !== 1) {
          throw retryableReservationError();
        }
        const accepted = await client.query(
          `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                  connector_id, batch_seq, status, http_status, response_json,
                  record_count, durable_prefix_count, manifest_fingerprint,
                  semantic_capability_identity, created_at, accepted_at
             FROM device_ingest_batch_outcomes
            WHERE device_id = $1 AND batch_id = $2`,
          [record.deviceId, record.batchId]
        );
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        return mapOutcome(accepted.rows?.[0]);
      });
    },

    async consumeEnrollmentCode(enrollmentCodeId: string, deviceId: string, consumedAt: string) {
      const result = await postgresQuery(
        POSTGRES_CONSUME_ENROLLMENT_CODE,
        [deviceId, consumedAt, enrollmentCodeId]
      );
      return result.rowCount === 1;
    },

    enrollmentCodeClaim,

    async createCredential(record: Row) {
      await postgresQuery(
        `INSERT INTO device_ingest_credentials(credential_id, device_id, token_hash, status, created_at, last_used_at, revoked_at)
         VALUES($1, $2, $3, $4, $5, $6, $7)`,
        [
          record.credentialId,
          record.deviceId,
          record.tokenHash,
          record.status ?? "active",
          record.createdAt,
          record.lastUsedAt ?? null,
          record.revokedAt ?? null,
        ]
      );
    },
    async createDevice(record: Row) {
      // ON CONFLICT DO NOTHING: device_id is deterministic per enrollment
      // code (see fix-enroll-pending-code-partial-write-idempotency design
      // D5), so a concurrent retry of the same pending code racing another
      // first attempt converges on one device row instead of a duplicate-key
      // error.
      await postgresQuery(
        `INSERT INTO device_exporters(device_id, owner_subject_id, display_name, status, agent_version, collector_protocol_version, last_heartbeat_at, last_error_json, created_at, updated_at, revoked_at)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
         ON CONFLICT(device_id) DO NOTHING`,
        [
          record.deviceId,
          record.ownerSubjectId,
          record.displayName,
          record.status ?? "active",
          record.agentVersion ?? null,
          record.collectorProtocolVersion ?? null,
          record.lastHeartbeatAt ?? null,
          record.lastError === undefined ? null : JSON.stringify(record.lastError),
          record.createdAt,
          record.updatedAt,
          record.revokedAt ?? null,
        ]
      );
    },

    async createEnrollmentCode(record: Row) {
      await postgresQuery(
        `INSERT INTO device_enrollment_codes(enrollment_code_id, code_hash, owner_subject_id, connector_id, local_binding_id, display_name, device_id, status, created_at, expires_at, consumed_at, revoked_at, collection_scope_json)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)`,
        [
          record.enrollmentCodeId,
          record.codeHash,
          record.ownerSubjectId,
          record.connectorId ?? "unknown",
          record.localBindingId ?? "default",
          record.displayName ?? null,
          record.deviceId ?? null,
          record.status ?? "pending",
          record.createdAt,
          record.expiresAt,
          record.consumedAt ?? null,
          record.revokedAt ?? null,
          record.collectionScope === undefined || record.collectionScope === null
            ? null
            : JSON.stringify(record.collectionScope),
        ]
      );
    },

    async ensureProcessingBatch(record: Row) {
      const existing = await this.getBatchOutcome(record.deviceId, record.batchId);
      const replay = replayOrConflict(existing, record);
      if (replay) {
        return replay;
      }
      try {
        await postgresQuery(
          `INSERT INTO device_ingest_batch_outcomes(
            device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
            connector_id, batch_seq, status, record_count, durable_prefix_count,
            manifest_fingerprint, semantic_capability_identity, record_positions_json, created_at
          ) VALUES($1, $2, $3, $4, $5, $6, $7, 'processing', $8, 0, $9, $10, $11, $12)`,
          [
            ...reservationIdentityBinds(record),
            record.recordCount,
            record.manifestFingerprint,
            record.semanticCapabilityIdentity,
            serializePositions({ refused: record.refusedPositions, saved: [] }),
            record.createdAt,
          ]
        );
      } catch (err) {
        const raced = await this.getBatchOutcome(record.deviceId, record.batchId);
        const replayed = replayOrConflict(raced, record);
        if (replayed) {
          return replayed;
        }
        throw err;
      }
      return this.getBatchOutcome(record.deviceId, record.batchId);
    },

    async findCredentialByTokenHash(tokenHash: string) {
      const result = await postgresQuery(
        `SELECT credential_id, device_id, token_hash, status, created_at, last_used_at, revoked_at
         FROM device_ingest_credentials WHERE token_hash = $1`,
        [tokenHash]
      );
      return mapCredential(result.rows[0]);
    },

    async findEnrollmentByCodeHash(codeHash: string) {
      const result = await postgresQuery(
        `SELECT enrollment_code_id, code_hash, owner_subject_id, connector_id, local_binding_id, display_name, device_id, status, created_at, expires_at, consumed_at, revoked_at, collection_scope_json
         FROM device_enrollment_codes WHERE code_hash = $1`,
        [codeHash]
      );
      return mapEnrollment(result.rows[0]);
    },

    async getBatchOutcome(deviceId: string, batchId: string) {
      const result = await postgresQuery(
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json,
                record_count, durable_prefix_count, manifest_fingerprint,
                semantic_capability_identity, record_positions_json, created_at, accepted_at
         FROM device_ingest_batch_outcomes WHERE device_id = $1 AND batch_id = $2`,
        [deviceId, batchId]
      );
      return mapOutcome(result.rows[0]);
    },

    async getDevice(deviceId: string) {
      const result = await postgresQuery(
        `SELECT device_id, owner_subject_id, display_name, status, agent_version, collector_protocol_version, last_heartbeat_at, last_error_json, created_at, updated_at, revoked_at
         FROM device_exporters WHERE device_id = $1`,
        [deviceId]
      );
      return mapDevice(result.rows[0]);
    },

    async getSourceInstance(deviceId: string, sourceInstanceId: string) {
      const result = await postgresQuery(
        `SELECT source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, display_name, status, last_error_json, last_heartbeat_at, last_heartbeat_status, records_pending, outbox_diagnostics_json, manifest_generation, created_at, updated_at, revoked_at
         FROM device_source_instances WHERE device_id = $1 AND source_instance_id = $2`,
        [deviceId, sourceInstanceId]
      );
      return mapSourceInstance(result.rows[0]);
    },

    async getSourceInstanceByBinding(deviceId: string, connectorId: string, localBindingId: string) {
      const result = await postgresQuery(
        `SELECT source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, display_name, status, last_error_json, last_heartbeat_at, last_heartbeat_status, records_pending, outbox_diagnostics_json, manifest_generation, created_at, updated_at, revoked_at
         FROM device_source_instances WHERE device_id = $1 AND connector_id = $2 AND local_binding_id = $3`,
        [deviceId, connectorId, localBindingId]
      );
      return mapSourceInstance(result.rows[0]);
    },

    async listBatchOutcomes({ deviceId = null, limit = 500 }: { deviceId?: string | null; limit?: number } = {}) {
      const result = await postgresQuery(
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json,
                record_count, durable_prefix_count, manifest_fingerprint,
                semantic_capability_identity, created_at, accepted_at
         FROM device_ingest_batch_outcomes
         WHERE ($1::text IS NULL OR device_id = $1)
         ORDER BY created_at DESC
         LIMIT $2`,
        [deviceId, limit]
      );
      return result.rows.map(mapOutcome);
    },

    async listDevices(ownerSubjectId: string) {
      const result = await postgresQuery(
        `SELECT device_id, owner_subject_id, display_name, status, agent_version, collector_protocol_version, last_heartbeat_at, last_error_json, created_at, updated_at, revoked_at
         FROM device_exporters
         WHERE owner_subject_id = $1
         ORDER BY created_at DESC, device_id ASC`,
        [ownerSubjectId]
      );
      return result.rows.map(mapDevice);
    },

    /** Source instances of the person's own devices only. */
    async listSourceInstancesForOwner(scope: PersonScope) {
      const { personId } = requirePersonScope(scope);
      const result = await postgresQuery(
        `SELECT s.source_instance_id, s.device_id, s.connector_id, s.connector_instance_id, s.local_binding_id, s.display_name, s.status, s.last_error_json, s.last_heartbeat_at, s.last_heartbeat_status, s.records_pending, s.outbox_diagnostics_json, s.manifest_generation, s.created_at, s.updated_at, s.revoked_at
         FROM device_source_instances s
         JOIN device_exporters d ON d.device_id = s.device_id
         WHERE d.owner_subject_id = $1
         ORDER BY s.device_id ASC, s.created_at DESC, s.source_instance_id ASC`,
        [personId]
      );
      return result.rows.map(mapSourceInstance);
    },

    /** Newest batch outcomes of the person's own devices only. */
    async listBatchOutcomesForOwner(scope: PersonScope, { limit = 500 }: { limit?: number } = {}) {
      const { personId } = requirePersonScope(scope);
      const result = await postgresQuery(
        `SELECT o.device_id, o.batch_id, o.body_hash, o.source_instance_id, o.connector_instance_id,
                o.connector_id, o.batch_seq, o.status, o.http_status, o.response_json,
                o.record_count, o.durable_prefix_count, o.manifest_fingerprint,
                o.semantic_capability_identity, o.created_at, o.accepted_at
         FROM device_ingest_batch_outcomes o
         JOIN device_exporters d ON d.device_id = o.device_id
         WHERE d.owner_subject_id = $1
         ORDER BY o.created_at DESC
         LIMIT $2`,
        [personId, limit]
      );
      return result.rows.map(mapOutcome);
    },

    async listSilentSourceInstances({
      silentBefore,
      limit,
    }: SilentSourceInstanceQuery): Promise<SilentSourceInstance[]> {
      // Textual twin of queries/device-exporters/list-silent-source-instances.sql;
      // the .sql artifacts are SQLite-only, so the two backends carry the same
      // statement in two places and must be edited together — including the
      // LIMIT, which is what keeps a fleet-wide outage a bounded batch.
      const result = await postgresQuery(
        `WITH params AS (SELECT $1::text AS cutoff, $2::integer AS cap), observed AS (
  SELECT dsi.source_instance_id, dsi.device_id, dsi.connector_id, dsi.connector_instance_id,
         de.owner_subject_id, dsi.last_heartbeat_at, dsi.last_heartbeat_status, dsi.records_pending,
         dsi.outbox_diagnostics_json -> 'reading' ->> 'state' AS reading_state, dsi.outbox_diagnostics_json -> 'reading' ->> 'state_since' AS reading_since,
         dsi.outbox_diagnostics_json -> 'reading' ->> 'last_complete_read_at' AS complete_read_at, dsi.outbox_diagnostics_json -> 'reading' ->> 'last_progress_at' AS read_progress_at,
         (SELECT o.accepted_at FROM device_ingest_batch_outcomes o
           WHERE o.device_id = dsi.device_id AND o.source_instance_id = dsi.source_instance_id AND o.status = 'accepted'
           ORDER BY o.created_at DESC LIMIT 1) AS last_ingest_at
  FROM device_source_instances dsi JOIN device_exporters de ON de.device_id = dsi.device_id
  WHERE dsi.last_heartbeat_at IS NOT NULL AND dsi.status = 'active' AND dsi.revoked_at IS NULL
    AND de.status = 'active' AND de.revoked_at IS NULL
), assessed AS (
  SELECT observed.*, CASE
    WHEN reading_state IN ('limited', 'skipped', 'incomplete') THEN
      GREATEST(COALESCE(complete_read_at, ''), COALESCE(read_progress_at, ''), COALESCE(reading_since, ''),
        CASE WHEN reading_state = 'skipped' OR complete_read_at IS NULL THEN COALESCE(last_ingest_at, '') ELSE '' END)
    WHEN reading_state IS NULL AND last_heartbeat_status = 'blocked' THEN last_ingest_at
    ELSE NULL END AS reading_anchor
  FROM observed
), episodes AS (
  SELECT assessed.*, CASE WHEN last_heartbeat_at <= cutoff THEN 'silent'
    WHEN reading_anchor < cutoff THEN 'reading' ELSE NULL END AS episode_kind,
    CASE WHEN last_heartbeat_at <= cutoff THEN last_heartbeat_at ELSE reading_anchor END AS episode_at
  FROM assessed CROSS JOIN params
), keyed AS (
  SELECT episodes.*, CASE WHEN episode_kind = 'reading' THEN 'att_device_reading_' ELSE 'att_device_silence_' END
    || source_instance_id || '_' || REPLACE(REPLACE(REPLACE(episode_at, '-', ''), ':', ''), '.', '') AS episode_id
  FROM episodes WHERE episode_kind IS NOT NULL
), pending AS (
  SELECT source_instance_id, device_id, connector_id, connector_instance_id, owner_subject_id,
         last_heartbeat_at, last_heartbeat_status, records_pending, episode_kind, episode_at,
         reading_state, reading_since, complete_read_at, read_progress_at, last_ingest_at,
         NULL AS resolve_attention_id,
         (SELECT COUNT(*) FROM connector_attention_records car WHERE car.attention_id = keyed.episode_id) AS attempts,
         (SELECT car.updated_at FROM connector_attention_records car WHERE car.attention_id = keyed.episode_id) AS attempted_at
  FROM keyed WHERE NOT EXISTS (
    SELECT 1 FROM connector_attention_records car WHERE car.attention_id = keyed.episode_id
      AND (car.record_json ->> 'notification_updated_at' IS NOT NULL OR car.lifecycle <> 'open')
  )
), recovered AS (
  SELECT o.source_instance_id, o.device_id, o.connector_id, o.connector_instance_id, o.owner_subject_id,
         o.last_heartbeat_at, o.last_heartbeat_status, o.records_pending, 'reading_recovered' AS episode_kind,
         NULL AS episode_at, o.reading_state, o.reading_since, o.complete_read_at, o.read_progress_at, o.last_ingest_at,
         car.attention_id AS resolve_attention_id, -1 AS attempts, car.updated_at AS attempted_at
  FROM observed o JOIN connector_attention_records car ON car.reason_code = 'device_collector_reading_stopped'
    AND car.lifecycle = 'open' AND car.record_json -> 'metadata' ->> 'source_instance_id' = o.source_instance_id
    AND car.connector_id = o.connector_id
    AND (o.connector_instance_id IS NULL OR car.connector_instance_id = o.connector_instance_id)
  WHERE (o.reading_state = 'complete' AND o.complete_read_at > car.record_json -> 'metadata' ->> 'reading_since')
     OR (o.read_progress_at > car.record_json -> 'metadata' ->> 'reading_since')
     OR ((o.reading_state = 'skipped' OR (o.complete_read_at IS NULL AND (o.reading_state IS NOT NULL OR o.last_heartbeat_status = 'healthy')))
         AND o.last_ingest_at > car.record_json -> 'metadata' ->> 'reading_since')
)
SELECT * FROM pending UNION ALL SELECT * FROM recovered
ORDER BY attempts ASC, attempted_at ASC, last_heartbeat_at ASC, device_id ASC, source_instance_id ASC
LIMIT (SELECT cap FROM params)`,
        [silentBefore, clampSilentLimit(limit)]
      );
      return result.rows
        .map(mapSilentSourceInstanceRow)
        .filter((row): row is SilentSourceInstance => row !== null);
    },

    async listSourceInstanceHeartbeatsByConnector(
      connectorId: string,
      options?: { connectorInstanceId?: string | null }
    ) {
      const connectorInstanceId = options?.connectorInstanceId ?? null;
      const result = await postgresQuery(
        `SELECT dsi.source_instance_id,
                dsi.device_id,
                dsi.connector_id,
                dsi.connector_instance_id,
                dsi.status AS source_status,
                dsi.last_error_json,
                dsi.last_heartbeat_at,
                dsi.last_heartbeat_status,
                dsi.records_pending,
                dsi.outbox_diagnostics_json,
                dsi.manifest_generation,
                dsi.updated_at,
                dio.last_ingest_at,
                de.display_name AS device_display_name,
                de.status AS device_status,
                de.revoked_at AS device_revoked_at
           FROM device_source_instances dsi
           JOIN device_exporters de ON de.device_id = dsi.device_id
           LEFT JOIN (
             SELECT device_id, source_instance_id, MAX(accepted_at) AS last_ingest_at
               FROM device_ingest_batch_outcomes
              WHERE status = 'accepted'
                AND device_id IN (
                  SELECT device_id FROM device_source_instances
                   WHERE connector_id = $1 AND ($2::text IS NULL OR connector_instance_id = $2)
                )
              GROUP BY device_id, source_instance_id
           ) dio ON dio.device_id = dsi.device_id AND dio.source_instance_id = dsi.source_instance_id
          WHERE dsi.connector_id = $1
            AND ($2::text IS NULL OR dsi.connector_instance_id = $2)
          ORDER BY (dsi.last_heartbeat_at IS NULL), dsi.last_heartbeat_at DESC NULLS LAST, dsi.device_id ASC, dsi.source_instance_id ASC`,
        [connectorId, connectorInstanceId]
      );
      return result.rows.map(mapSourceInstanceHeartbeatRow);
    },

    async listSourceInstances({ deviceId = null }: { deviceId?: string | null } = {}) {
      const result = await postgresQuery(
        `SELECT source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, display_name, status, last_error_json, last_heartbeat_at, last_heartbeat_status, records_pending, outbox_diagnostics_json, manifest_generation, created_at, updated_at, revoked_at
         FROM device_source_instances
         WHERE ($1::text IS NULL OR device_id = $1)
         ORDER BY device_id ASC, created_at DESC, source_instance_id ASC`,
        [deviceId]
      );
      return result.rows.map(mapSourceInstance);
    },

    async markCredentialUsed(credentialId: string, usedAt: string) {
      return await withPostgresTransaction(async (client) => {
        // Share the device row lock with conditional revoke. The first
        // authenticated request either leaves durable evidence or is declined.
        const active = await client.query(
          `SELECT d.device_id FROM device_exporters d
            JOIN device_ingest_credentials c ON c.device_id = d.device_id
            WHERE c.credential_id = $1 AND d.status = 'active' FOR SHARE OF d`,
          [credentialId]
        );
        if (!active.rowCount) return false;
        const marked = await client.query(
          "UPDATE device_ingest_credentials SET last_used_at = $1 WHERE credential_id = $2 AND status = 'active'",
          [usedAt, credentialId]
        );
        return marked.rowCount === 1;
      });
    },

    async markDeviceHeartbeat(deviceId: string, record: Row) {
      const result = await postgresQuery(
        `UPDATE device_exporters
            SET updated_at = $1, last_heartbeat_at = $2, agent_version = COALESCE($3, agent_version), last_error_json = $4::jsonb
          WHERE device_id = $5 AND status = 'active'`,
        [
          record.receivedAt,
          record.receivedAt,
          record.agentVersion ?? null,
          record.lastError === undefined ? null : JSON.stringify(record.lastError),
          deviceId,
        ]
      );
      return result.rowCount;
    },

    async markSourceInstanceHeartbeat(deviceId: string, sourceInstanceId: string, record: Row) {
      const lastErrorJson =
        record.lastError === undefined || record.lastError === null ? null : JSON.stringify(record.lastError);
      const outboxDiagnosticsJson = serializeOutboxDiagnostics(record.outboxDiagnostics);
      const result = await postgresQuery(
        `UPDATE device_source_instances
            SET updated_at = $1,
                last_error_json = CASE
                  WHEN $2::jsonb IS NOT NULL THEN $2::jsonb
                  WHEN ($3::jsonb ->> 'dead_letter')::int > 0 THEN last_error_json
                  ELSE NULL
                END,
                last_heartbeat_at = $4,
                last_heartbeat_status = $5,
                records_pending = $6,
                outbox_diagnostics_json = $3::jsonb,
                manifest_generation = (SELECT manifest_generation FROM connector_instances WHERE connector_instance_id = device_source_instances.connector_instance_id)
          WHERE device_id = $7 AND source_instance_id = $8 AND status = 'active'`,
        [
          record.receivedAt,
          lastErrorJson,
          outboxDiagnosticsJson,
          record.receivedAt,
          normalizeHeartbeatStatus(record.status),
          normalizeRecordsPending(record.recordsPending),
          deviceId,
          sourceInstanceId,
        ]
      );
      return result.rowCount;
    },

    async recordBatchOutcome(record: Row) {
      const existingResult = await postgresQuery(
        `SELECT device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
                connector_id, batch_seq, status, http_status, response_json,
                record_count, durable_prefix_count, created_at, accepted_at
         FROM device_ingest_batch_outcomes WHERE device_id = $1 AND batch_id = $2`,
        [record.deviceId, record.batchId]
      );
      const existing = mapOutcome(existingResult.rows[0]);
      const replay = replayOrConflict(existing, record);
      if (replay) {
        return { kind: "replayed", outcome: replay };
      }

      const normalized = normalizeOutcome(record);
      const acceptedCount = Number((record.response as Record<string, unknown> | null)?.accepted_record_count ?? 0);
      await postgresQuery(
        `INSERT INTO device_ingest_batch_outcomes(
          device_id, batch_id, body_hash, source_instance_id, connector_instance_id,
          connector_id, batch_seq, status, http_status, response_json, record_count,
          durable_prefix_count, created_at, accepted_at
        ) VALUES($1, $2, $3, $4, $5, $6, $7, 'accepted', $8, $9::jsonb, $10, $11, $12, $13)`,
        [
          normalized.deviceId,
          normalized.batchId,
          normalized.bodyHash,
          normalized.sourceInstanceId,
          normalized.connectorInstanceId,
          normalized.connectorId,
          normalized.batchSeq,
          normalized.httpStatus,
          normalized.responseJson,
          acceptedCount,
          acceptedCount,
          normalized.createdAt,
          normalized.createdAt,
        ]
      );
      return {
        kind: "created",
        outcome: mapOutcome({
          accepted_at: normalized.createdAt,
          batch_id: normalized.batchId,
          batch_seq: normalized.batchSeq,
          body_hash: normalized.bodyHash,
          connector_id: normalized.connectorId,
          connector_instance_id: normalized.connectorInstanceId,
          created_at: normalized.createdAt,
          device_id: normalized.deviceId,
          durable_prefix_count: acceptedCount,
          http_status: normalized.httpStatus,
          record_count: acceptedCount,
          response_json: normalized.responseJson,
          source_instance_id: normalized.sourceInstanceId,
          status: "accepted",
        }),
      };
    },

    async refreshProcessingAttemptContext(record: Row) {
      const existing = await this.getBatchOutcome(record.deviceId, record.batchId);
      const next = existing && restartedReservation(existing, record as RefreshedAttempt);
      // Only while the row is still as read: a save of an older attempt can move the prefix in between.
      const result =
        next &&
        (await postgresQuery(
          `UPDATE device_ingest_batch_outcomes
              SET durable_prefix_count = $8, record_positions_json = $9, record_count = $10,
                  manifest_fingerprint = $11, semantic_capability_identity = $12
            WHERE device_id = $1 AND batch_id = $2 AND body_hash = $3
              AND source_instance_id = $4 AND connector_instance_id = $5
              AND connector_id = $6 AND batch_seq = $7 AND status = 'processing'
              AND durable_prefix_count = $13 AND record_count = $14 AND manifest_fingerprint = $15`,
          [
            ...reservationIdentityBinds(record),
            next.prefix,
            serializePositions(next.positions),
            record.recordCount,
            record.manifestFingerprint,
            record.semanticCapabilityIdentity,
            existing.durablePrefixCount,
            existing.recordCount,
            existing.manifestFingerprint,
          ]
        ));
      if (result?.rowCount !== 1) {
        throw retryableReservationError("device ingest reservation context is no longer current");
      }
      return this.getBatchOutcome(record.deviceId, record.batchId);
    },

    // Design D6 (fix-enroll-stable-binding-identity-key), qualified by
    // sourceKind per D7 (fix-enroll-source-kind-identity-gap). Resolves the
    // device identity a first-time enroll for this (owner, connector,
    // sourceKind, binding) should use, adopting an orphaned partial-write
    // device if one exists rather than always minting fresh identity.
    //
    // sourceKind is part of the identity key — not just the local binding
    // name — because the same owner, connector, and binding name can be
    // enrolled under two structurally distinct connector-instance kinds
    // (local_device vs browser_collector; see connector-source-kind.ts).
    // Without this qualifier, an orphan created under one kind could be
    // adopted by an enrollment resolving to the other, silently merging two
    // unrelated identities. The caller resolves sourceKind from the
    // connector's manifest BEFORE calling this method (never derived here),
    // so the same qualifier is available for both the lock key and the
    // orphan-eligibility predicate.
    //
    // Serialization: the lookup-then-create decision is itself a race — two
    // genuinely concurrent enroll attempts for the same still-empty binding
    // could both observe "no orphan" and each create a distinct device
    // before either commits, since neither has written anything yet for the
    // per-device lock (rotateDeviceCredential's SELECT...FOR UPDATE) to
    // serialize on. This method closes that gap with a DURABLE,
    // database-backed serialization boundary — pg_advisory_xact_lock keyed
    // on the (owner, connector, sourceKind, binding) tuple, held for exactly
    // the find-or-create decision and released automatically on
    // commit/rollback — never a process-local lock (worthless across
    // concurrent requests on the same or different processes; useless
    // against real Postgres concurrency).
    //
    // Orphan eligibility (see the WHERE clause): exact owner_subject_id +
    // connector_id + source_kind + local_binding_id match; never had a code
    // successfully consumed for it (device_enrollment_codes.status =
    // 'consumed'); not revoked. If more than one candidate somehow exists
    // (should be unreachable given this method is the only writer, but the
    // query is defensive), this FAILS CLOSED by throwing rather than
    // silently picking one — an ambiguous orphan set must never be resolved
    // by guessing.
    async resolveOrCreateEnrollmentDevice(params: {
      ownerSubjectId: string;
      connectorId: string;
      sourceKind: string;
      localBindingId: string;
      candidateDeviceId: string;
      candidateSourceInstanceId: string;
      displayName: string;
      collectorProtocolVersion: string | null;
      now: string;
    }) {
      return await withPostgresTransaction(async (client: PostgresTransactionClient) => {
        const lockKey = advisoryEnrollmentBindingKey(
          params.ownerSubjectId,
          params.connectorId,
          params.sourceKind,
          params.localBindingId
        );
        await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [lockKey]);

        const orphans = await client.query(
          `SELECT dsi.device_id, dsi.source_instance_id
             FROM device_source_instances dsi
             JOIN device_exporters de ON de.device_id = dsi.device_id
            WHERE de.owner_subject_id = $1
              AND dsi.connector_id = $2
              AND dsi.source_kind = $3
              AND dsi.local_binding_id = $4
              AND dsi.status != 'revoked'
              AND de.status != 'revoked'
              AND NOT EXISTS (
                SELECT 1 FROM device_enrollment_codes dec
                WHERE dec.device_id = dsi.device_id AND dec.status = 'consumed'
              )
            ORDER BY dsi.created_at DESC FOR UPDATE OF de`,
          [params.ownerSubjectId, params.connectorId, params.sourceKind, params.localBindingId]
        );
        if (orphans.rows.length > 1) {
          throw new Error(
            `resolveOrCreateEnrollmentDevice: ambiguous orphan set (${orphans.rows.length} candidates) for owner=${params.ownerSubjectId} connector=${params.connectorId} sourceKind=${params.sourceKind} binding=${params.localBindingId}; refusing to guess`
          );
        }
        // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
        const orphan = orphans.rows[0];
        if (orphan) {
          return { adopted: true, deviceId: orphan.device_id, sourceInstanceId: orphan.source_instance_id };
        }

        await client.query(
          `INSERT INTO device_exporters(device_id, owner_subject_id, display_name, status, agent_version, collector_protocol_version, last_heartbeat_at, last_error_json, created_at, updated_at, revoked_at)
           VALUES($1, $2, $3, 'active', NULL, $4, NULL, NULL, $5, $5, NULL)
           ON CONFLICT(device_id) DO NOTHING`,
          [
            params.candidateDeviceId,
            params.ownerSubjectId,
            params.displayName,
            params.collectorProtocolVersion,
            params.now,
          ]
        );
        // A placeholder source-instance row (connector_instance_id NULL) is
        // created in the SAME locked transaction as the device, not left for
        // the caller's later upsertSourceInstance call. Otherwise the orphan
        // query above — which requires a device_source_instances row to
        // exist — would never see a device between the moment this
        // transaction commits and the moment the caller's own (unlocked)
        // upsertSourceInstance runs, so a concurrent second attempt's lock
        // acquisition in that window would wrongly conclude no orphan exists
        // and create a SECOND, independent device for the same binding.
        // upsertSourceInstance's own ON CONFLICT(device_id, connector_id,
        // local_binding_id) safely fills in the real connector_instance_id
        // afterward.
        await client.query(
          `INSERT INTO device_source_instances(source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, source_kind, display_name, status, last_error_json, created_at, updated_at, revoked_at)
           VALUES($1, $2, $3, NULL, $4, $5, $6, 'active', NULL, $7, $7, NULL)
           ON CONFLICT(device_id, connector_id, local_binding_id) DO NOTHING`,
          [
            params.candidateSourceInstanceId,
            params.candidateDeviceId,
            params.connectorId,
            params.localBindingId,
            params.sourceKind,
            params.displayName,
            params.now,
          ]
        );
        return {
          adopted: false,
          deviceId: params.candidateDeviceId,
          sourceInstanceId: params.candidateSourceInstanceId,
        };
      });
    },

    async revokeDevice(deviceId: string, revokedAt: string, onlyUnused = false) {
      return await withPostgresTransaction(async (client) => {
        // The cascade below can end multiple sources. Lock them before the device and
        // its links, in the same order as a repair adopting a partially paired device.
        await client.query(
          `SELECT connector_instance_id FROM connector_instances
            WHERE owner_subject_id = (SELECT owner_subject_id FROM device_exporters WHERE device_id = $1)
              AND connector_instance_id IN (SELECT connector_instance_id FROM device_source_instances WHERE device_id = $1)
            ORDER BY connector_instance_id FOR UPDATE`,
          [deviceId]
        );
        if (onlyUnused) {
          const active = await client.query(
            "SELECT device_id FROM device_exporters WHERE device_id = $1 AND status = 'active' FOR UPDATE",
            [deviceId]
          );
          if (!active.rowCount) return false;
          // A fresh snapshot after acquiring the lock sees the first request's evidence.
          const unused = await client.query(
            `SELECT 1 FROM device_exporters d WHERE d.device_id = $1 AND ${UNUSED_DEVICE}`,
            [deviceId]
          );
          if (!unused.rowCount) return false;
        }
        await client.query(
          `UPDATE device_exporters SET status = 'revoked', revoked_at = $1, updated_at = $1 WHERE device_id = $2`,
          [revokedAt, deviceId]
        );
        await client.query(
          `UPDATE device_ingest_credentials SET status = 'revoked', revoked_at = $1 WHERE device_id = $2 AND status <> 'revoked'`,
          [revokedAt, deviceId]
        );
        // Cascade revoke to the local-collector source instances bound to this
        // device and, where safe, to the connector_instances those source
        // instances reference. Source instances are revoked first so the
        // connector_instance update can use NOT EXISTS to spare any
        // connector_instance still referenced by another device's non-revoked
        // source instance (stable-binding re-enrollment lane).
        await client.query(
          `UPDATE device_source_instances
              SET status = 'revoked', revoked_at = $1, updated_at = $1
            WHERE device_id = $2 AND status <> 'revoked'`,
          [revokedAt, deviceId]
        );
        await client.query(
          `UPDATE connector_instances ci
              SET status = 'revoked', revoked_at = $1, updated_at = $1
            WHERE ci.status <> 'revoked'
              AND ci.connector_instance_id IN (
                SELECT connector_instance_id
                FROM device_source_instances
                WHERE device_id = $2
                  AND connector_instance_id IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1
                FROM device_source_instances active
                WHERE active.connector_instance_id = ci.connector_instance_id
                  AND active.status <> 'revoked'
              )`,
          [revokedAt, deviceId]
        );
        return true;
      });
    },

    async revokeEnrollmentCode(enrollmentCodeId: string, revokedAt: string) {
      const result = await postgresQuery(
        `UPDATE device_enrollment_codes SET status = 'revoked', revoked_at = $1
         WHERE enrollment_code_id = $2 AND status = 'pending'`,
        [revokedAt, enrollmentCodeId]
      );
      return result.rowCount === 1;
    },

    // Revoke every non-revoked credential for the device and install exactly one
    // fresh credential, so a re-enroll (idempotent-response retry) yields a
    // single current token and invalidates any previously issued token. See
    // decouple-device-enrollment-from-ingest-writer-admission design D2.
    //
    // Serialization: the revoke UPDATE alone only locks rows it actually
    // matches. When the device has ZERO credential rows yet (the D5
    // empty-device first-attempt case — concurrent first enrolls for the same
    // pending code, or the very first rotation any device ever gets), the
    // revoke touches nothing and takes no lock, so two concurrent
    // transactions can both fall through to INSERT and each commit an active
    // credential — violating "exactly one active credential." Lock the
    // device's OWN identity row first with SELECT ... FOR UPDATE: that row is
    // guaranteed to exist (created by createDevice before any rotation is
    // ever attempted) and is guaranteed unique per device, so it is always a
    // real serialization point regardless of how many credential rows exist.
    // A concurrent rotation for the SAME device blocks on this lock until the
    // first transaction commits, then re-reads the now-revoked prior
    // credential and inserts its own — exactly-once-active is a database
    // invariant, not a race on which UPDATE happens to touch a row.
    async rotateDeviceCredential(record: Row) {
      await withPostgresTransaction(async (client: PostgresTransactionClient) => {
        const locked = await client.query("SELECT device_id FROM device_exporters WHERE device_id = $1 FOR UPDATE", [
          record.deviceId,
        ]);
        if (locked.rowCount === 0) {
          throw new Error(`rotateDeviceCredential: no device_exporters row for device_id ${record.deviceId}`);
        }
        await client.query(
          `UPDATE device_ingest_credentials SET status = 'revoked', revoked_at = $1 WHERE device_id = $2 AND status <> 'revoked'`,
          [record.rotatedAt, record.deviceId]
        );
        await client.query(
          `INSERT INTO device_ingest_credentials(credential_id, device_id, token_hash, status, created_at, last_used_at, revoked_at)
           VALUES($1, $2, $3, 'active', $4, NULL, NULL)`,
          [record.credentialId, record.deviceId, record.tokenHash, record.createdAt]
        );
      });
    },

    async upsertSourceInstance(record: Row) {
      await postgresQuery(
        `INSERT INTO device_source_instances(source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, source_kind, display_name, status, last_error_json, created_at, updated_at, revoked_at)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         ON CONFLICT(device_id, connector_id, local_binding_id) DO UPDATE SET
           source_instance_id = excluded.source_instance_id,
           connector_instance_id = excluded.connector_instance_id,
           source_kind = excluded.source_kind,
           display_name = excluded.display_name,
           status = excluded.status,
           last_error_json = excluded.last_error_json,
           updated_at = excluded.updated_at,
           revoked_at = excluded.revoked_at`,
        [
          record.sourceInstanceId,
          record.deviceId,
          record.connectorId,
          record.connectorInstanceId ?? null,
          record.localBindingId,
          record.sourceKind ?? null,
          record.displayName ?? null,
          record.status ?? "active",
          record.lastError === undefined ? null : JSON.stringify(record.lastError),
          record.createdAt,
          record.updatedAt,
          record.revokedAt ?? null,
        ]
      );
    },
  };
}

type DeviceExporterStore =
  | ReturnType<typeof createSqliteDeviceExporterStore>
  | ReturnType<typeof createPostgresDeviceExporterStore>;

export function createDeviceExporterStore(): DeviceExporterStore {
  return isPostgresStorageBackend() ? createPostgresDeviceExporterStore() : createSqliteDeviceExporterStore();
}

let defaultStore: DeviceExporterStore | null = null;
let defaultStoreBackend: string | null = null;

export function getDefaultDeviceExporterStore(): DeviceExporterStore {
  const backend = getStorageBackendKind();
  if (!defaultStore || defaultStoreBackend !== backend) {
    defaultStore = createDeviceExporterStore();
    defaultStoreBackend = backend;
  }
  return defaultStore;
}
