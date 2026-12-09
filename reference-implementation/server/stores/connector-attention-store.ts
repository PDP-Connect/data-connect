// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable structured-attention record store for the reference operator
 * console.
 *
 * Persists `AttentionRecord` shapes from `runtime/attention.ts` so the
 * connection-health projection can read non-secret attention evidence
 * per (connector_id, connector_instance_id) without bouncing through the
 * scheduler's coarse `human_attention_needed` flag.
 *
 * Reference-only: this is not a PDPP Core surface. Callers (controller,
 * scheduler, controller-side detectors) wrap their attention decisions in
 * `upsertAttention`; the projection layer reads via
 * `listOpenAttentionForConnection` and trusts the runtime's redaction.
 */

import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import type { AttentionLifecycle, AttentionRecord, NotificationState } from "../../runtime/attention.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../owner-auth.ts";
import {
  type PersonScope,
  type SystemScope,
  postgresPersonConnectionFilter,
  requirePersonScope,
  requireSystemScope,
  sqlitePersonConnectionFilter,
} from "../person-scope.ts";
import { getStorageBackendKind, isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { makeDefaultAccountConnectorInstanceId } from "./connector-instance-store.ts";

const OPEN_LIFECYCLES = ["open", "acknowledged", "in_progress"];
const VALID_LIFECYCLES = new Set([
  "open",
  "acknowledged",
  "in_progress",
  "resolved",
  "expired",
  "cancelled",
  "superseded",
]);
const TERMINAL_LIFECYCLES = new Set(["resolved", "expired", "cancelled", "superseded"]);
const ALLOWED_TRANSITIONS: Record<AttentionLifecycle, Set<string>> = {
  acknowledged: new Set(["in_progress", "resolved", "expired", "cancelled", "superseded"]),
  cancelled: new Set(),
  expired: new Set(),
  in_progress: new Set(["resolved", "expired", "cancelled", "superseded"]),
  open: new Set(["acknowledged", "in_progress", "resolved", "expired", "cancelled", "superseded"]),
  resolved: new Set(),
  superseded: new Set(),
};

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const EXPIRE_DUE_LIMIT = 200;
const TERMINAL_RUN_ATTENTION_RECONCILE_LIMIT = MAX_LIST_LIMIT;
const TERMINAL_RUN_EVENT_TYPES = [
  "run.completed",
  "run.failed",
  "run.browser_surface_failed",
  "run.cancelled",
  "run.abandoned",
];

/** Row projection for the transition/notification single-row lookups. */
interface AttentionLifecycleRow {
  lifecycle: AttentionLifecycle;
  record_json: string | unknown;
}
/** Row projection for the open-attention list read. */
interface AttentionListRow {
  attention_id: string;
  record_json: string | unknown;
}
/** Row projection for the expire-due read (adds `expires_at`). */
type AttentionExpireRow = AttentionListRow & { expires_at: string | null };

/** Encoded columns for an attention upsert. */
interface UpsertArgs {
  attentionId: string;
  connectionId: string;
  connectorId: string;
  connectorInstanceId: string;
  createdAt: string;
  dedupeKey: string;
  expiresAt: string | null;
  lifecycle: AttentionLifecycle;
  reasonCode: string;
  recordJson: string;
  runId: string | null;
  sensitivity: string;
  updatedAt: string;
}

interface UpsertInput {
  connectorId?: string | null;
  connectorInstanceId?: string | null;
  /**
   * Compare-and-set guard. When set, an UPDATE of an existing row only happens
   * if that row's lifecycle is still one of these; otherwise the write is a
   * no-op and the stored record is returned unchanged. A caller that reads,
   * decides, then writes cannot otherwise avoid clobbering a transition that
   * landed in between — checking before writing only narrows the window, it does
   * not close it, because the check and the write are two statements.
   */
  onlyIfLifecycleIn?: readonly string[];
  record: AttentionRecord;
}

interface ListInput {
  connectorId?: string | null;
  connectorInstanceId?: string | null;
  limit?: number | null;
}

interface ExpireDueInput {
  connectorId?: string | null;
  connectorInstanceId?: string | null;
  limit?: number | null;
  now?: string | null;
}

interface TransitionInput {
  attentionId?: string | null;
  now?: string | null;
  to: string;
}

interface NotificationOutcomeInput {
  attentionId?: string | null;
  now?: string | null;
  /**
   * When true, the write only lands if the record is still `open` and carries
   * no outcome yet, and the comparison happens inside the UPDATE rather than in
   * a preceding read. Without it this is a read-then-replace: an owner decision
   * taken between the read and the write is lost, and an outcome already
   * recorded is overwritten by a later one.
   *
   * Opt-in because the other callers of this method record outcomes for runs
   * whose lifecycle is not `open` and legitimately restate an outcome; only the
   * silence notifier needs first-write-wins.
   */
  onlyIfUnresolvedAndUnrecorded?: boolean;
  outcome: string;
  reason?: string | null;
}

interface ReconcileTerminalRunsInput {
  limit?: number | null;
  now?: string | null;
}

interface ExpireAllDueInput {
  limit?: number | null;
  now?: string | null;
}

export interface ConnectorAttentionStore {
  /** Install-wide sweep: cancels open attention tied to terminal runs. No person filter. */
  cancelOpenAttentionForTerminalRuns: (scope: SystemScope, input?: ReconcileTerminalRunsInput) => Promise<AttentionRecord[]>;
  /**
   * Install-wide due-attention expiry, scoped by nothing but lifecycle and
   * `expires_at` — the maintenance-sweep sibling of
   * `expireDueAttentionForConnection` (which requires a `connectorId` and is
   * still used only by an exact single-connection read). Same shape as
   * `cancelOpenAttentionForTerminalRuns` above: a bounded, ordered batch read
   * followed by one `UPDATE` per due row, safe to call from a periodic sweep
   * with no connection enumeration required.
   */
  expireAllDueAttention: (scope: SystemScope, input?: ExpireAllDueInput) => Promise<AttentionRecord[]>;
  expireDueAttentionForConnection: (scope: PersonScope, input?: ExpireDueInput) => Promise<AttentionRecord[]>;
  /**
   * Exact single-record read, independent of lifecycle. The list readers above
   * all filter to open lifecycles, so they cannot distinguish a record that
   * never existed from one the owner resolved — a caller that must not
   * re-open a resolved record needs to see the resolved row itself.
   */
  getAttentionById: (scope: PersonScope, attentionId: string) => Promise<AttentionRecord | null>;
  /** Page-scoped durable evidence keyed by exact connector_instance_id. */
  listOpenAttentionByConnectorInstanceIds: (
    scope: PersonScope,
    connectorInstanceIds: readonly (string | null | undefined)[],
    input?: { limit?: number | null; now?: string | null }
  ) => Promise<Map<string, AttentionRecord[]>>;
  listOpenAttentionForConnection: (scope: PersonScope, input?: ListInput) => Promise<(AttentionRecord | null)[]>;
  recordNotificationOutcomeById: (scope: PersonScope, input: NotificationOutcomeInput) => Promise<AttentionRecord | null>;
  transitionAttention: (scope: PersonScope, input: TransitionInput) => Promise<AttentionRecord | null>;
  upsertAttention: (scope: PersonScope, input: UpsertInput) => Promise<AttentionRecord>;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

const SQLITE_BATCH_INSTANCE_ID_CHUNK_SIZE = 900;

function exactConnectorInstanceIds(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.map(nonEmptyString).filter((value): value is string => value !== null))];
}

function chunked<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size));
  }
  return chunks;
}

function defaultConnectorInstanceId(connectorId: string): string {
  return makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureRecordShape(record: unknown): asserts record is AttentionRecord {
  if (!record || typeof record !== "object") {
    throw new Error("connector attention store: record must be an object");
  }
  const bag = record as Record<string, unknown>;
  const required = [
    "id",
    "dedupe_key",
    "connection_id",
    "reason_code",
    "lifecycle",
    "sensitivity",
    "created_at",
    "updated_at",
  ];
  for (const field of required) {
    if (typeof bag[field] !== "string" || !bag[field]) {
      throw new Error(`connector attention store: record.${field} is required`);
    }
  }
  if (!VALID_LIFECYCLES.has(bag.lifecycle as string)) {
    throw new Error(`connector attention store: invalid lifecycle ${bag.lifecycle}`);
  }
}

function rowToRecord(
  row: AttentionListRow | AttentionLifecycleRow | AttentionExpireRow | null | undefined
): AttentionRecord | null {
  if (!row) {
    return null;
  }
  const json = typeof row.record_json === "string" ? row.record_json : JSON.stringify(row.record_json);
  let parsed: AttentionRecord;
  try {
    parsed = JSON.parse(json) as AttentionRecord;
  } catch {
    const attentionId = "attention_id" in row ? row.attention_id : "";
    // biome-ignore lint/style/useErrorCause: This compatibility path preserves the established error shape and propagation.
    throw new Error(`connector attention store: malformed record_json for ${attentionId}`);
  }
  // The persisted record_json is authoritative for the AttentionRecord
  // shape; the column projections are duplicated for indexed predicates
  // only. Trust the column-side lifecycle for callers that want to filter
  // without parsing JSON, but return the parsed record verbatim so the
  // projection sees exactly what the writer redacted.
  return parsed;
}

function encodeUpsertArgs(record: AttentionRecord, connectorId: string, connectorInstanceId: string): UpsertArgs {
  ensureRecordShape(record);
  return {
    attentionId: record.id,
    connectionId: record.connection_id,
    connectorId,
    connectorInstanceId,
    createdAt: record.created_at,
    dedupeKey: record.dedupe_key,
    expiresAt: nonEmptyString(record.expires_at),
    lifecycle: record.lifecycle,
    reasonCode: record.reason_code,
    recordJson: JSON.stringify(record),
    runId: nonEmptyString(record.run_id),
    sensitivity: record.sensitivity,
    updatedAt: record.updated_at,
  };
}

function clampLimit(limit: unknown): number {
  const raw = Number(limit);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_LIST_LIMIT;
  }
  return Math.max(1, Math.min(Math.floor(raw), MAX_LIST_LIMIT));
}

function buildSqliteOpenPredicate(lifecycles: readonly string[]): string {
  const placeholders = lifecycles.map(() => "?").join(", ");
  return `lifecycle IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)`;
}

function expiresAtOrBefore(expiresAt: string | null | undefined, now: string): boolean {
  const expiresMs = Date.parse(expiresAt as string);
  const nowMs = Date.parse(now);
  return Number.isFinite(expiresMs) && Number.isFinite(nowMs) && expiresMs <= nowMs;
}

function expiredRecord(record: AttentionRecord | null, now: string): AttentionRecord {
  return {
    ...(record as AttentionRecord),
    lifecycle: "expired",
    updated_at: now,
  };
}

function cancelledRecord(record: AttentionRecord | null, now: string): AttentionRecord {
  return {
    ...(record as AttentionRecord),
    lifecycle: "cancelled",
    updated_at: now,
  };
}

function transitionedRecord(
  row: AttentionLifecycleRow,
  attentionId: string,
  to: string,
  updatedAt: string
): AttentionRecord {
  const current = row.lifecycle;
  if (TERMINAL_LIFECYCLES.has(current)) {
    throw new Error(`transitionAttention: ${attentionId} is terminal (${current})`);
  }
  if (!ALLOWED_TRANSITIONS[current].has(to)) {
    throw new Error(`transitionAttention: invalid transition ${current} -> ${to} for ${attentionId}`);
  }
  const record = rowToRecord(row) as AttentionRecord;
  return { ...record, lifecycle: to as AttentionLifecycle, updated_at: updatedAt };
}

const VALID_NOTIFICATION_STATES = new Set(["acknowledged", "failed", "pending", "sent", "suppressed"]);

function applyNotificationOutcomeToRecord(
  record: AttentionRecord,
  { outcome, reason, now }: { outcome: string; reason?: string | null | undefined; now: string }
): AttentionRecord {
  if (!VALID_NOTIFICATION_STATES.has(outcome)) {
    throw new Error(`recordNotificationOutcomeById: invalid outcome ${outcome}`);
  }
  const trimmedReason = nonEmptyString(reason);
  return {
    ...record,
    notification_reason: trimmedReason,
    notification_state: outcome as NotificationState,
    notification_updated_at: now,
  };
}

export function createSqliteConnectorAttentionStore(): ConnectorAttentionStore {
  return {
    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async cancelOpenAttentionForTerminalRuns(scope: SystemScope, {
      now,
      limit,
    }: ReconcileTerminalRunsInput = {}): Promise<AttentionRecord[]> {
      requireSystemScope(scope);
      const updatedAt = nonEmptyString(now) || nowIso();
      const bounded = clampLimit(limit ?? TERMINAL_RUN_ATTENTION_RECONCILE_LIMIT);
      const rows = [
        ...iterateDynamicSqlAcknowledged<AttentionListRow>(
          `SELECT attention_id, record_json
             FROM connector_attention_records AS attention
            WHERE attention.lifecycle IN (${OPEN_LIFECYCLES.map(() => "?").join(", ")})
              AND attention.run_id IS NOT NULL
              AND EXISTS (
                SELECT 1
                  FROM spine_events AS terminal
                 WHERE terminal.run_id = attention.run_id
                   AND terminal.event_type IN (${TERMINAL_RUN_EVENT_TYPES.map(() => "?").join(", ")})
                 LIMIT 1
              )
            ORDER BY attention.updated_at DESC
            LIMIT ?`,
          [...OPEN_LIFECYCLES, ...TERMINAL_RUN_EVENT_TYPES, bounded]
        ),
      ];
      const cancelled: AttentionRecord[] = [];
      for (const row of rows) {
        const next = cancelledRecord(rowToRecord(row), updatedAt);
        execDynamicSqlAcknowledged(
          `UPDATE connector_attention_records
              SET lifecycle = ?, updated_at = ?, record_json = ?
            WHERE attention_id = ?`,
          ["cancelled", updatedAt, JSON.stringify(next), row.attention_id]
        );
        cancelled.push(next);
      }
      return cancelled;
    },

    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async expireAllDueAttention(scope: SystemScope, { now, limit }: ExpireAllDueInput = {}): Promise<AttentionRecord[]> {
      requireSystemScope(scope);
      const updatedAt = nonEmptyString(now) || nowIso();
      const bounded = clampLimit(limit ?? EXPIRE_DUE_LIMIT);
      const rows = [
        ...iterateDynamicSqlAcknowledged<AttentionExpireRow>(
          `SELECT attention_id, record_json, expires_at
             FROM connector_attention_records
            WHERE lifecycle IN (${OPEN_LIFECYCLES.map(() => "?").join(", ")})
              AND expires_at IS NOT NULL
              AND expires_at <= ?
            ORDER BY updated_at DESC
            LIMIT ?`,
          [...OPEN_LIFECYCLES, updatedAt, bounded]
        ),
      ];
      const expired: AttentionRecord[] = [];
      for (const row of rows) {
        if (!expiresAtOrBefore(row.expires_at, updatedAt)) {
          continue;
        }
        const next = expiredRecord(rowToRecord(row), updatedAt);
        execDynamicSqlAcknowledged(
          `UPDATE connector_attention_records
              SET lifecycle = ?, updated_at = ?, record_json = ?
            WHERE attention_id = ?`,
          ["expired", updatedAt, JSON.stringify(next), row.attention_id]
        );
        expired.push(next);
      }
      return expired;
    },

    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async expireDueAttentionForConnection(scope: PersonScope, {
      connectorId,
      connectorInstanceId,
      now,
      limit,
    }: ExpireDueInput = {}): Promise<AttentionRecord[]> {
      requirePersonScope(scope);
      const filter = sqlitePersonConnectionFilter(scope);
      const id = nonEmptyString(connectorId);
      if (!id) {
        throw new Error("expireDueAttentionForConnection: connectorId is required");
      }
      const instance = nonEmptyString(connectorInstanceId) || defaultConnectorInstanceId(id);
      const updatedAt = nonEmptyString(now) || nowIso();
      const bounded = clampLimit(limit ?? EXPIRE_DUE_LIMIT);
      const rows = [
        ...iterateDynamicSqlAcknowledged<AttentionExpireRow>(
          `SELECT attention_id, record_json, expires_at
             FROM connector_attention_records
            WHERE connector_id = ?
              AND connector_instance_id = ?
              AND lifecycle IN (${OPEN_LIFECYCLES.map(() => "?").join(", ")})
              AND expires_at IS NOT NULL
              AND expires_at <= ?
              AND ${filter.sql}
            ORDER BY updated_at DESC
            LIMIT ?`,
          [id, instance, ...OPEN_LIFECYCLES, updatedAt, ...filter.binds, bounded]
        ),
      ];
      const expired: AttentionRecord[] = [];
      for (const row of rows) {
        if (!expiresAtOrBefore(row.expires_at, updatedAt)) {
          continue;
        }
        const next = expiredRecord(rowToRecord(row), updatedAt);
        execDynamicSqlAcknowledged(
          `UPDATE connector_attention_records
              SET lifecycle = ?, updated_at = ?, record_json = ?
            WHERE attention_id = ?
              AND ${filter.sql}`,
          ["expired", updatedAt, JSON.stringify(next), row.attention_id, ...filter.binds]
        );
        expired.push(next);
      }
      return expired;
    },

    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async getAttentionById(scope: PersonScope, attentionId: string): Promise<AttentionRecord | null> {
      requirePersonScope(scope);
      const filter = sqlitePersonConnectionFilter(scope);
      const id = nonEmptyString(attentionId);
      if (!id) {
        throw new Error("getAttentionById: attentionId is required");
      }
      // REVIEWED-DYNAMIC: single-row lookup for the store-owned table.
      // Deliberately unfiltered by lifecycle: the point of this read is to see
      // terminal records, which every list reader here hides.
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const row = [
        ...iterateDynamicSqlAcknowledged<AttentionLifecycleRow>(
          `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = ? AND ${filter.sql} LIMIT 1`,
          [id, ...filter.binds]
        ),
      ][0];
      return row ? (rowToRecord(row) as AttentionRecord) : null;
    },

    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async listOpenAttentionByConnectorInstanceIds(
      scope: PersonScope,
      connectorInstanceIds,
      { limit, now }: { limit?: number | null; now?: string | null } = {}
    ): Promise<Map<string, AttentionRecord[]>> {
      requirePersonScope(scope);
      const filter = sqlitePersonConnectionFilter(scope);
      const ids = exactConnectorInstanceIds(connectorInstanceIds);
      if (!ids.length) {
        return new Map();
      }
      const bounded = clampLimit(limit);
      const readAt = nonEmptyString(now) || nowIso();
      const result = new Map<string, AttentionRecord[]>();
      for (const chunk of chunked(ids, SQLITE_BATCH_INSTANCE_ID_CHUNK_SIZE)) {
        const rows = [
          ...iterateDynamicSqlAcknowledged<AttentionListRow & { connector_instance_id: string }>(
            `WITH ranked AS (
             SELECT connector_instance_id, attention_id, record_json,
                    ROW_NUMBER() OVER (PARTITION BY connector_instance_id ORDER BY updated_at DESC) AS row_number
             FROM connector_attention_records
             WHERE connector_instance_id IN (${chunk.map(() => "?").join(", ")})
               AND ${buildSqliteOpenPredicate(OPEN_LIFECYCLES)}
               AND ${filter.sql}
           ) SELECT connector_instance_id, attention_id, record_json FROM ranked WHERE row_number <= ? ORDER BY connector_instance_id, row_number`,
            [...chunk, ...OPEN_LIFECYCLES, readAt, ...filter.binds, bounded]
          ),
        ];
        for (const row of rows) {
          const record = rowToRecord(row);
          if (!record) {
            continue;
          }
          const records = result.get(row.connector_instance_id) ?? [];
          records.push(record);
          result.set(row.connector_instance_id, records);
        }
      }
      return result;
    },

    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async listOpenAttentionForConnection(scope: PersonScope, {
      connectorId,
      connectorInstanceId,
      limit,
    }: ListInput = {}): Promise<(AttentionRecord | null)[]> {
      requirePersonScope(scope);
      const filter = sqlitePersonConnectionFilter(scope);
      const id = nonEmptyString(connectorId);
      if (!id) {
        throw new Error("listOpenAttentionForConnection: connectorId is required");
      }
      const instance = nonEmptyString(connectorInstanceId) || defaultConnectorInstanceId(id);
      const bounded = clampLimit(limit);
      // REVIEWED-DYNAMIC: parameterized read over the store-owned table.
      // Bounded by `limit` (clamped to MAX_LIST_LIMIT) so a connection with
      // unusual attention churn cannot fan out the dashboard list call.
      const rows = [
        ...iterateDynamicSqlAcknowledged<AttentionListRow>(
          `SELECT attention_id, record_json
             FROM connector_attention_records
            WHERE connector_id = ?
              AND connector_instance_id = ?
              AND ${buildSqliteOpenPredicate(OPEN_LIFECYCLES)}
              AND ${filter.sql}
            ORDER BY updated_at DESC
            LIMIT ?`,
          [id, instance, ...OPEN_LIFECYCLES, nowIso(), ...filter.binds, bounded]
        ),
      ];
      return rows.map(rowToRecord);
    },

    /**
     * Update the durable `notification_state` axis on an existing row
     * without touching lifecycle. The push fanout uses this to record
     * whether delivery actually reached the owner so the operator
     * console can answer "did we tell them?" without re-reading
     * transport logs. Lifecycle is intentionally preserved — a
     * `failed` outcome must NOT terminate the attention; the spec
     * scenario "Notification failure does not cause a run storm"
     * requires the unresolved owner action to remain visible.
     */
    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async recordNotificationOutcomeById(scope: PersonScope, {
      attentionId,
      outcome,
      reason,
      now,
      onlyIfUnresolvedAndUnrecorded,
    }: NotificationOutcomeInput): Promise<AttentionRecord | null> {
      requirePersonScope(scope);
      const filter = sqlitePersonConnectionFilter(scope);
      const id = nonEmptyString(attentionId);
      if (!id) {
        throw new Error("recordNotificationOutcomeById: attentionId is required");
      }
      const updatedAt = nonEmptyString(now) || nowIso();
      // REVIEWED-DYNAMIC: single-row lookup for the store-owned table.
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const row = [
        ...iterateDynamicSqlAcknowledged<AttentionLifecycleRow>(
          `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = ? AND ${filter.sql} LIMIT 1`,
          [id, ...filter.binds]
        ),
      ][0];
      if (!row) {
        return null;
      }
      const record = rowToRecord(row) as AttentionRecord;
      const next = applyNotificationOutcomeToRecord(record, { now: updatedAt, outcome, reason });
      // REVIEWED-DYNAMIC: notification-axis mutation for the store-owned table.
      // `updated_at` and `lifecycle` columns are intentionally left as-is so
      // an external notification outcome does not look like a lifecycle event
      // to projection consumers that read the column shape.
      //
      // Under the guard the predicate is evaluated by the database as part of
      // the write, not by the SELECT above. That is the whole point: the owner
      // can resolve the notice between the read and the write, and a caller-side
      // check would still overwrite the decision it never saw.
      const guarded = Boolean(onlyIfUnresolvedAndUnrecorded);
      const changed = execDynamicSqlAcknowledged(
        guarded
          ? `UPDATE connector_attention_records SET record_json = ?
              WHERE attention_id = ?
                AND lifecycle = 'open'
                AND json_extract(record_json, '$.notification_updated_at') IS NULL
                AND ${filter.sql}`
          : `UPDATE connector_attention_records SET record_json = ? WHERE attention_id = ? AND ${filter.sql}`,
        [JSON.stringify(next), id, ...filter.binds]
      );
      if (guarded && changed.changes !== 1) {
        // Refused. Return what is stored so the caller sees the outcome that
        // actually holds rather than the one it proposed.
        // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
        const stored = [
          ...iterateDynamicSqlAcknowledged<AttentionLifecycleRow>(
            `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = ? AND ${filter.sql} LIMIT 1`,
            [id, ...filter.binds]
          ),
        ][0];
        return stored ? (rowToRecord(stored) as AttentionRecord) : null;
      }
      return next;
    },

    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async transitionAttention(scope: PersonScope, { attentionId, to, now }: TransitionInput): Promise<AttentionRecord | null> {
      requirePersonScope(scope);
      const filter = sqlitePersonConnectionFilter(scope);
      const id = nonEmptyString(attentionId);
      if (!id) {
        throw new Error("transitionAttention: attentionId is required");
      }
      if (!VALID_LIFECYCLES.has(to)) {
        throw new Error(`transitionAttention: invalid target lifecycle ${to}`);
      }
      const updatedAt = nonEmptyString(now) || nowIso();
      // REVIEWED-DYNAMIC: single-row lookup for the store-owned table.
      // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
      const row = [
        ...iterateDynamicSqlAcknowledged<AttentionLifecycleRow>(
          `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = ? AND ${filter.sql} LIMIT 1`,
          [id, ...filter.binds]
        ),
      ][0];
      if (!row) {
        return null;
      }
      const next = transitionedRecord(row, id, to, updatedAt);
      // REVIEWED-DYNAMIC: lifecycle mutation for the store-owned table.
      execDynamicSqlAcknowledged(
        `UPDATE connector_attention_records
            SET lifecycle = ?, updated_at = ?, record_json = ?
          WHERE attention_id = ?
            AND ${filter.sql}`,
        [to, updatedAt, JSON.stringify(next), id, ...filter.binds]
      );
      return next;
    },
    // biome-ignore lint/suspicious/useAwait: sync sqlite driver; async satisfies the shared ConnectorAttentionStore contract.
    async upsertAttention(scope: PersonScope, {
      record,
      connectorId,
      connectorInstanceId,
      onlyIfLifecycleIn,
    }: UpsertInput): Promise<AttentionRecord> {
      requirePersonScope(scope);
      const id = nonEmptyString(connectorId);
      if (!id) {
        throw new Error("upsertAttention: connectorId is required");
      }
      const instance = nonEmptyString(connectorInstanceId) || defaultConnectorInstanceId(id);
      const args = encodeUpsertArgs(record, id, instance);
      // Person filter: INSERT uses "? NOT IN (...)" where ? is the connector_instance_id being inserted.
      // DO UPDATE WHERE uses the standard column-name form.
      const insertFilter = sqlitePersonConnectionFilter(scope, "?");
      const updateFilter = sqlitePersonConnectionFilter(scope);
      // Compare-and-set on the stored lifecycle, evaluated by the database as
      // part of the same statement that writes. A guard in the caller cannot do
      // this: between its read and its write, an owner request can land, and the
      // write would then overwrite a decision the caller never saw.
      const lifecycleGuardClause = onlyIfLifecycleIn?.length
        ? ` AND connector_attention_records.lifecycle IN (${onlyIfLifecycleIn.map(() => "?").join(", ")})`
        : "";
      const guard = ` WHERE ${updateFilter.sql}${lifecycleGuardClause}`;
      const guardParams = [...updateFilter.binds, ...(onlyIfLifecycleIn?.length ? [...onlyIfLifecycleIn] : [])];
      // REVIEWED-DYNAMIC: connector_attention_records is owned by this store
      // and is not represented in the static query registry yet.
      execDynamicSqlAcknowledged(
        `INSERT INTO connector_attention_records(
           attention_id, dedupe_key, connector_id, connector_instance_id, connection_id,
           run_id, reason_code, lifecycle, sensitivity, expires_at, record_json, created_at, updated_at
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${insertFilter.sql}
         ON CONFLICT(attention_id) DO UPDATE SET
           dedupe_key = excluded.dedupe_key,
           connector_id = excluded.connector_id,
           connector_instance_id = excluded.connector_instance_id,
           connection_id = excluded.connection_id,
           run_id = excluded.run_id,
           reason_code = excluded.reason_code,
           lifecycle = excluded.lifecycle,
           sensitivity = excluded.sensitivity,
           expires_at = excluded.expires_at,
           record_json = excluded.record_json,
           updated_at = excluded.updated_at${guard}`,
        [
          args.attentionId,
          args.dedupeKey,
          args.connectorId,
          args.connectorInstanceId,
          args.connectionId,
          args.runId,
          args.reasonCode,
          args.lifecycle,
          args.sensitivity,
          args.expiresAt,
          args.recordJson,
          args.createdAt,
          args.updatedAt,
          args.connectorInstanceId,
          ...insertFilter.binds,
          ...guardParams,
        ]
      );
      // A refused write leaves the stored row untouched; return what is actually
      // stored so a caller cannot mistake its own candidate for the outcome.
      if (onlyIfLifecycleIn?.length) {
        const stored = [
          ...iterateDynamicSqlAcknowledged<AttentionLifecycleRow>(
            `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = ? AND ${updateFilter.sql} LIMIT 1`,
            [args.attentionId, ...updateFilter.binds]
          ),
        ][0];
        return stored ? (rowToRecord(stored) as AttentionRecord) : record;
      }
      return record;
    },
  };
}

export function createPostgresConnectorAttentionStore(): ConnectorAttentionStore {
  return {
    async cancelOpenAttentionForTerminalRuns(scope: SystemScope, {
      now,
      limit,
    }: ReconcileTerminalRunsInput = {}): Promise<AttentionRecord[]> {
      requireSystemScope(scope);
      const updatedAt = nonEmptyString(now) || nowIso();
      const bounded = clampLimit(limit ?? TERMINAL_RUN_ATTENTION_RECONCILE_LIMIT);
      const result = await postgresQuery(
        `SELECT attention.attention_id, attention.record_json
           FROM connector_attention_records AS attention
          WHERE attention.lifecycle = ANY($1::text[])
            AND attention.run_id IS NOT NULL
            AND EXISTS (
              SELECT 1
                FROM spine_events AS terminal
               WHERE terminal.run_id = attention.run_id
                 AND terminal.event_type = ANY($2::text[])
               LIMIT 1
            )
          ORDER BY attention.updated_at DESC
          LIMIT $3`,
        [OPEN_LIFECYCLES, TERMINAL_RUN_EVENT_TYPES, bounded]
      );
      const cancelled: AttentionRecord[] = [];
      for (const row of result.rows as AttentionListRow[]) {
        const next = cancelledRecord(rowToRecord(row), updatedAt);
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        await postgresQuery(
          `UPDATE connector_attention_records
              SET lifecycle = $1, updated_at = $2, record_json = $3::jsonb
            WHERE attention_id = $4`,
          ["cancelled", updatedAt, JSON.stringify(next), row.attention_id]
        );
        cancelled.push(next);
      }
      return cancelled;
    },

    async expireAllDueAttention(scope: SystemScope, { now, limit }: ExpireAllDueInput = {}): Promise<AttentionRecord[]> {
      requireSystemScope(scope);
      const updatedAt = nonEmptyString(now) || nowIso();
      const bounded = clampLimit(limit ?? EXPIRE_DUE_LIMIT);
      const result = await postgresQuery(
        `SELECT attention_id, record_json, expires_at
           FROM connector_attention_records
          WHERE lifecycle = ANY($1::text[])
            AND expires_at IS NOT NULL
            AND expires_at <= $2
          ORDER BY updated_at DESC
          LIMIT $3`,
        [OPEN_LIFECYCLES, updatedAt, bounded]
      );
      const expired: AttentionRecord[] = [];
      for (const row of result.rows as AttentionExpireRow[]) {
        if (!expiresAtOrBefore(row.expires_at, updatedAt)) {
          continue;
        }
        const next = expiredRecord(rowToRecord(row), updatedAt);
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        await postgresQuery(
          `UPDATE connector_attention_records
              SET lifecycle = $1, updated_at = $2, record_json = $3::jsonb
            WHERE attention_id = $4`,
          ["expired", updatedAt, JSON.stringify(next), row.attention_id]
        );
        expired.push(next);
      }
      return expired;
    },

    async expireDueAttentionForConnection(scope: PersonScope, {
      connectorId,
      connectorInstanceId,
      now,
      limit,
    }: ExpireDueInput = {}): Promise<AttentionRecord[]> {
      requirePersonScope(scope);
      // SELECT: $1=connectorId $2=instance $3=lifecycles $4=updatedAt $5=personId $6=bounded
      const selectFilter = postgresPersonConnectionFilter(scope, 5);
      // UPDATE: $1=lifecycle $2=updatedAt $3=record_json $4=attention_id $5=personId
      const updateFilter = postgresPersonConnectionFilter(scope, 5);
      const id = nonEmptyString(connectorId);
      if (!id) {
        throw new Error("expireDueAttentionForConnection: connectorId is required");
      }
      const instance = nonEmptyString(connectorInstanceId) || defaultConnectorInstanceId(id);
      const updatedAt = nonEmptyString(now) || nowIso();
      const bounded = clampLimit(limit ?? EXPIRE_DUE_LIMIT);
      const result = await postgresQuery(
        `SELECT attention_id, record_json, expires_at
           FROM connector_attention_records
          WHERE connector_id = $1
            AND connector_instance_id = $2
            AND lifecycle = ANY($3::text[])
            AND expires_at IS NOT NULL
            AND expires_at <= $4
            AND ${selectFilter.sql}
          ORDER BY updated_at DESC
          LIMIT $6`,
        [id, instance, OPEN_LIFECYCLES, updatedAt, selectFilter.param, bounded]
      );
      const expired: AttentionRecord[] = [];
      for (const row of result.rows as AttentionExpireRow[]) {
        if (!expiresAtOrBefore(row.expires_at, updatedAt)) {
          continue;
        }
        const next = expiredRecord(rowToRecord(row), updatedAt);
        // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
        await postgresQuery(
          `UPDATE connector_attention_records
              SET lifecycle = $1, updated_at = $2, record_json = $3::jsonb
            WHERE attention_id = $4
              AND ${updateFilter.sql}`,
          ["expired", updatedAt, JSON.stringify(next), row.attention_id, updateFilter.param]
        );
        expired.push(next);
      }
      return expired;
    },

    async getAttentionById(scope: PersonScope, attentionId: string): Promise<AttentionRecord | null> {
      requirePersonScope(scope);
      // $1=attentionId $2=personId
      const filter = postgresPersonConnectionFilter(scope, 2);
      const id = nonEmptyString(attentionId);
      if (!id) {
        throw new Error("getAttentionById: attentionId is required");
      }
      // Deliberately unfiltered by lifecycle; see the SQLite twin's comment.
      const lookup = await postgresQuery(
        `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = $1 AND ${filter.sql}`,
        [id, filter.param]
      );
      const row = lookup.rows[0] as AttentionLifecycleRow | undefined;
      return row ? (rowToRecord(row) as AttentionRecord) : null;
    },

    async listOpenAttentionByConnectorInstanceIds(
      scope: PersonScope,
      connectorInstanceIds,
      { limit, now }: { limit?: number | null; now?: string | null } = {}
    ): Promise<Map<string, AttentionRecord[]>> {
      requirePersonScope(scope);
      // $1=ids $2=lifecycles $3=readAt $4=personId $5=bounded
      const filter = postgresPersonConnectionFilter(scope, 4);
      const ids = exactConnectorInstanceIds(connectorInstanceIds);
      if (!ids.length) {
        return new Map();
      }
      const bounded = clampLimit(limit);
      const readAt = nonEmptyString(now) || nowIso();
      const query = await postgresQuery<AttentionListRow & { connector_instance_id: string }>(
        `WITH ranked AS (
           SELECT connector_instance_id, attention_id, record_json,
                  ROW_NUMBER() OVER (PARTITION BY connector_instance_id ORDER BY updated_at DESC) AS row_number
           FROM connector_attention_records
           WHERE connector_instance_id = ANY($1::text[])
             AND lifecycle = ANY($2::text[])
             AND (expires_at IS NULL OR expires_at > $3)
             AND ${filter.sql}
         ) SELECT connector_instance_id, attention_id, record_json FROM ranked WHERE row_number <= $5 ORDER BY connector_instance_id, row_number`,
        [ids, OPEN_LIFECYCLES, readAt, filter.param, bounded]
      );
      const result = new Map<string, AttentionRecord[]>();
      for (const row of query.rows) {
        const record = rowToRecord(row);
        if (!record) {
          continue;
        }
        const records = result.get(row.connector_instance_id) ?? [];
        records.push(record);
        result.set(row.connector_instance_id, records);
      }
      return result;
    },

    async listOpenAttentionForConnection(scope: PersonScope, {
      connectorId,
      connectorInstanceId,
      limit,
    }: ListInput = {}): Promise<(AttentionRecord | null)[]> {
      requirePersonScope(scope);
      // $1=connectorId $2=instance $3=lifecycles $4=readAt $5=personId $6=bounded
      const filter = postgresPersonConnectionFilter(scope, 5);
      const id = nonEmptyString(connectorId);
      if (!id) {
        throw new Error("listOpenAttentionForConnection: connectorId is required");
      }
      const instance = nonEmptyString(connectorInstanceId) || defaultConnectorInstanceId(id);
      const bounded = clampLimit(limit);
      const result = await postgresQuery(
        `SELECT attention_id, record_json
           FROM connector_attention_records
          WHERE connector_id = $1
            AND connector_instance_id = $2
            AND lifecycle = ANY($3::text[])
            AND (expires_at IS NULL OR expires_at > $4)
            AND ${filter.sql}
          ORDER BY updated_at DESC
          LIMIT $6`,
        [id, instance, OPEN_LIFECYCLES, nowIso(), filter.param, bounded]
      );
      return (result.rows as AttentionListRow[]).map(rowToRecord);
    },

    async recordNotificationOutcomeById(scope: PersonScope, {
      attentionId,
      outcome,
      reason,
      now,
      onlyIfUnresolvedAndUnrecorded,
    }: NotificationOutcomeInput): Promise<AttentionRecord | null> {
      requirePersonScope(scope);
      // $1=attentionId $2=personId
      const readFilter = postgresPersonConnectionFilter(scope, 2);
      // UPDATE: $1=record_json $2=attentionId $3=personId
      const writeFilter = postgresPersonConnectionFilter(scope, 3);
      const id = nonEmptyString(attentionId);
      if (!id) {
        throw new Error("recordNotificationOutcomeById: attentionId is required");
      }
      const updatedAt = nonEmptyString(now) || nowIso();
      const lookup = await postgresQuery(
        `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = $1 AND ${readFilter.sql}`,
        [id, readFilter.param]
      );
      const row = lookup.rows[0] as AttentionLifecycleRow | undefined;
      if (!row) {
        return null;
      }
      const record = rowToRecord(row) as AttentionRecord;
      const next = applyNotificationOutcomeToRecord(record, { now: updatedAt, outcome, reason });
      // See the SQLite twin: under the guard the predicate belongs to the write.
      const guarded = Boolean(onlyIfUnresolvedAndUnrecorded);
      const changed = await postgresQuery(
        guarded
          ? `UPDATE connector_attention_records SET record_json = $1::jsonb
              WHERE attention_id = $2
                AND lifecycle = 'open'
                AND record_json ->> 'notification_updated_at' IS NULL
                AND ${writeFilter.sql}`
          : `UPDATE connector_attention_records SET record_json = $1::jsonb WHERE attention_id = $2 AND ${writeFilter.sql}`,
        [JSON.stringify(next), id, writeFilter.param]
      );
      if (guarded && changed.rowCount !== 1) {
        const stored = await postgresQuery(
          `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = $1 AND ${readFilter.sql}`,
          [id, readFilter.param]
        );
        const storedRow = stored.rows[0] as AttentionLifecycleRow | undefined;
        return storedRow ? (rowToRecord(storedRow) as AttentionRecord) : null;
      }
      return next;
    },

    async transitionAttention(scope: PersonScope, { attentionId, to, now }: TransitionInput): Promise<AttentionRecord | null> {
      requirePersonScope(scope);
      // SELECT: $1=attentionId $2=personId
      const readFilter = postgresPersonConnectionFilter(scope, 2);
      // UPDATE: $1=lifecycle $2=updatedAt $3=record_json $4=attentionId $5=personId
      const writeFilter = postgresPersonConnectionFilter(scope, 5);
      const id = nonEmptyString(attentionId);
      if (!id) {
        throw new Error("transitionAttention: attentionId is required");
      }
      if (!VALID_LIFECYCLES.has(to)) {
        throw new Error(`transitionAttention: invalid target lifecycle ${to}`);
      }
      const updatedAt = nonEmptyString(now) || nowIso();
      const lookup = await postgresQuery(
        `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = $1 AND ${readFilter.sql}`,
        [id, readFilter.param]
      );
      const row = lookup.rows[0] as AttentionLifecycleRow | undefined;
      if (!row) {
        return null;
      }
      const next = transitionedRecord(row, id, to, updatedAt);
      await postgresQuery(
        `UPDATE connector_attention_records
            SET lifecycle = $1, updated_at = $2, record_json = $3::jsonb
          WHERE attention_id = $4
            AND ${writeFilter.sql}`,
        [to, updatedAt, JSON.stringify(next), id, writeFilter.param]
      );
      return next;
    },
    async upsertAttention(scope: PersonScope, {
      record,
      connectorId,
      connectorInstanceId,
      onlyIfLifecycleIn,
    }: UpsertInput): Promise<AttentionRecord> {
      requirePersonScope(scope);
      const id = nonEmptyString(connectorId);
      if (!id) {
        throw new Error("upsertAttention: connectorId is required");
      }
      const instance = nonEmptyString(connectorInstanceId) || defaultConnectorInstanceId(id);
      const args = encodeUpsertArgs(record, id, instance);
      // See the SQLite twin: the guard belongs in the writing statement.
      // $4 is connector_instance_id; $14 is personId for INSERT SELECT WHERE;
      // $15 is personId for DO UPDATE WHERE; lifecycle guard starts at $16.
      const insertFilter = postgresPersonConnectionFilter(scope, 14);
      const updateFilter = postgresPersonConnectionFilter(scope, 15);
      const lifecycleGuardClause = onlyIfLifecycleIn?.length
        ? ` AND connector_attention_records.lifecycle IN (${onlyIfLifecycleIn.map((_unused, i) => `$${16 + i}`).join(", ")})`
        : "";
      const guard = ` WHERE ${updateFilter.sql}${lifecycleGuardClause}`;
      const guardParams = onlyIfLifecycleIn?.length ? [...onlyIfLifecycleIn] : [];
      await postgresQuery(
        `INSERT INTO connector_attention_records(
           attention_id, dedupe_key, connector_id, connector_instance_id, connection_id,
           run_id, reason_code, lifecycle, sensitivity, expires_at, record_json, created_at, updated_at
         ) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13
           WHERE $4 NOT IN (SELECT other_people.connector_instance_id FROM connector_instances AS other_people WHERE other_people.owner_subject_id <> $14)
         ON CONFLICT (attention_id) DO UPDATE SET
           dedupe_key = EXCLUDED.dedupe_key,
           connector_id = EXCLUDED.connector_id,
           connector_instance_id = EXCLUDED.connector_instance_id,
           connection_id = EXCLUDED.connection_id,
           run_id = EXCLUDED.run_id,
           reason_code = EXCLUDED.reason_code,
           lifecycle = EXCLUDED.lifecycle,
           sensitivity = EXCLUDED.sensitivity,
           expires_at = EXCLUDED.expires_at,
           record_json = EXCLUDED.record_json,
           updated_at = EXCLUDED.updated_at${guard}`,
        [
          args.attentionId,
          args.dedupeKey,
          args.connectorId,
          args.connectorInstanceId,
          args.connectionId,
          args.runId,
          args.reasonCode,
          args.lifecycle,
          args.sensitivity,
          args.expiresAt,
          args.recordJson,
          args.createdAt,
          args.updatedAt,
          insertFilter.param,
          updateFilter.param,
          ...guardParams,
        ]
      );
      if (onlyIfLifecycleIn?.length) {
        const readBackFilter = postgresPersonConnectionFilter(scope, 2);
        const stored = await postgresQuery(
          `SELECT record_json, lifecycle FROM connector_attention_records WHERE attention_id = $1 AND ${readBackFilter.sql}`,
          [args.attentionId, readBackFilter.param]
        );
        const storedRow = stored.rows[0] as AttentionLifecycleRow | undefined;
        return storedRow ? (rowToRecord(storedRow) as AttentionRecord) : record;
      }
      return record;
    },
  };
}

export function createConnectorAttentionStore(): ConnectorAttentionStore {
  return isPostgresStorageBackend() ? createPostgresConnectorAttentionStore() : createSqliteConnectorAttentionStore();
}

let defaultStore: ConnectorAttentionStore | null = null;
let defaultBackend: string | null = null;

export function getDefaultConnectorAttentionStore(): ConnectorAttentionStore {
  const backend = getStorageBackendKind();
  if (!defaultStore || defaultBackend !== backend) {
    defaultStore = createConnectorAttentionStore();
    defaultBackend = backend;
  }
  return defaultStore;
}

/**
 * Test/admin hook. Resets the cached store so a process that swaps the
 * storage backend mid-life (only the test harness does this) picks up
 * fresh credentials and prepared statements.
 */
export function resetDefaultConnectorAttentionStoreCache(): void {
  defaultStore = null;
  defaultBackend = null;
}
