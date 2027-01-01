// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// SchedulerStore — production storage interface for the connector
// schedule registry and the controller-managed active-run registry.
//
// The surface is deliberately *semantic*: it speaks in lifecycle terms
// (`createSchedule`, `setScheduleEnabled`, `upsertActiveRun`,
// `listActiveRuns`) and returns domain records, not SQLite rows. Callers
// see `enabled: boolean`, never the underlying `0 | 1` integer column,
// and never see registered query keys, prepared statements, or `getDb()`.
//
// Behavior preserved verbatim from the controller helpers being replaced:
//   - One schedule row per connector instance with semantic fields
//     (interval_seconds, jitter_seconds, enabled, created_at, updated_at).
//   - `enabled` round-trips as a boolean across the public surface; the
//     SQLite-flavored 0/1 conversion lives inside this module.
//   - Active-run records are one per connector instance with `run_id` unique
//     across the registry; `upsertActiveRun` fails closed on
//     connector-instance collisions and preserves the incumbent row rather
//     than replacing it.
//
// Spine reconciliation, in-memory `activeRuns` projections, and the
// `wasRunAdjudicatedAbandoned` accessor stay in the controller. The store
// is the persistence seam only.

import { randomUUID } from "node:crypto";
import { readLatestProductHistory, readScheduledFailureStreaks } from "./sqlite-scheduler-history.ts";
import { historyCountParameter } from "../../runtime/scheduler/history-count.ts";

import {
  allowUnboundedReadAcknowledged,
  exec,
  execDynamicSqlAcknowledged,
  getMany,
  getOne,
  iterateDynamicSqlAcknowledged,
  referenceQueries,
  writeTransaction,
} from "../../lib/db.ts";
import { CUT_WHILE_ASKING_REASON, RESTART_TERMINAL_REASONS } from "../../lib/restart-reasons.ts";
import { HISTORY_IMPORT_ROWS, readHistoryContinuation } from "../../lib/history-import.ts";
import { readDailySlotStart, storedDailySlotStart, type DailySlotHistoryRow, type DailySlotStart } from "../../runtime/scheduler-daily-slot.ts";
import type { SourceRun } from "../../lib/source-hold.ts";
import {
  assertConnectorLifecycleAvailable,
  connectorLifecycleDataDir,
  withConnectorLifecycleLock,
  withConnectorLifecycleLockSync,
} from "../connector-lifecycle-lock.ts";
import { postgresPersonConnectionFilter, requireSystemScope, type StorageScope, type SystemScope, sqlitePersonConnectionFilter } from "../person-scope.ts";
import {
  getStorageBackendKind,
  isPostgresReadIndexValid,
  isPostgresStorageBackend,
  postgresQuery,
  postgresQueryWithoutJit,
  withPostgresTransaction,
} from "../postgres-storage.ts";

// ─── Domain records (public, semantic) ──────────────────────────────────────

export interface ScheduleRecord {
  readonly owner_assisted?: boolean;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly created_at: string;
  readonly enabled: boolean;
  /**
   * Changes in the same write as every flip of `enabled` and whenever the
   * scheduler stops. An automatic run records the value it was admitted under
   * and may start only while the stored value still equals it, so work queued
   * before a stop, disable or re-enable can never start after it.
   */
  readonly generation: string;
  readonly interval_seconds: number;
  readonly jitter_seconds: number;
  readonly updated_at: string;
  /**
   * Set only on a row read from the store that wrote it, and only while a
   * generation change meant for this schedule has failed to reach the database.
   * Its stored `generation` then still belongs to work that must not start, so
   * admission refuses the schedule until the change is retried and lands.
   */
  readonly invalidationPending?: true;
}

export interface ScheduleCreate {
  readonly owner_assisted?: boolean;
  readonly connector_id: string;
  readonly connector_instance_id?: string;
  readonly created_at: string;
  readonly enabled: boolean;
  readonly interval_seconds: number;
  readonly jitter_seconds: number;
  readonly updated_at: string;
}

export interface ScheduleUpdate {
  readonly owner_assisted?: boolean;
  readonly enabled: boolean;
  readonly interval_seconds: number;
  readonly jitter_seconds: number;
  readonly updated_at: string;
}

export interface ActiveRunRecord {
  readonly connector_id: string;
  readonly connector_instance_id?: string;
  readonly run_generation: number;
  readonly run_id: string;
  readonly scenario_id: string;
  readonly started_at: string;
  readonly trace_id: string;
}

/**
 * Durable source-webhook dispatch result. This is intentionally separate
 * from `controller_active_runs`: active rows are deleted when a run reaches a
 * terminal state, but a webhook retry must still recover the original handle.
 */
export interface SourceWebhookRunReceipt {
  readonly action: "schedule_run";
  readonly automation_mode: string | null;
  readonly automation_summary: string | null;
  readonly body_hash: string;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly event_id: string;
  readonly owner_subject_id: string;
  readonly run_id: string;
  readonly source_id: string;
  readonly started_at: string;
  readonly trace_id: string;
}

export interface SourceWebhookRunAdmissionInput {
  readonly active_run: ActiveRunRecord;
  readonly source_event: {
    readonly action: "schedule_run";
    readonly automation_mode: string | null;
    readonly automation_summary: string | null;
    readonly body_hash: string;
    readonly event_id: string;
    readonly owner_subject_id: string;
    readonly received_at: string;
    readonly source_id: string;
  };
}

export type SourceWebhookRunAdmission =
  | { readonly kind: "admitted" }
  | { readonly kind: "active_run_exists" }
  | { readonly kind: "generic_claim_exists" }
  | { readonly kind: "replay"; readonly receipt: SourceWebhookRunReceipt }
  | { readonly kind: "conflict"; readonly receipt: SourceWebhookRunReceipt };

export interface SchedulerRunHistoryRecord {
  /**
   * `run_history.actor_type` — the actor_type of the run's terminal spine
   * event (e.g. `local_device` for a run a device terminal commit recorded).
   * `null` = provenance not known: the row is still running, predates the
   * column and is not yet backfilled, or its run has spine events but no
   * terminal one. The scheduler's own append writes `runtime`.
   * Selected only by the product readers.
   */
  readonly actorType?: string | null;
  readonly attempt: number;
  readonly checkpointSummary: Record<string, unknown> | null;
  readonly completedAt: string;
  readonly connectorError?: Record<string, unknown> | null;
  readonly connectorId: string;
  readonly connectorInstanceId?: string | null;
  readonly error?: string;
  /**
   * `run_history.facts_json` — SpineSummary-relevant fields not promoted to
   * indexed scalars (`known_gaps`, `collection_facts`, `recovery_only`,
   * browser-surface fields). Present only on rows the generalized run-grain
   * writer or backfill stage wrote; `null` for scheduler-only rows predating
   * that column's use and for rows read via readers that never selected it.
   */
  readonly factsJson?: Record<string, unknown> | null;
  readonly failureReason?: string | null;
  readonly knownGaps: readonly Record<string, unknown>[];
  /** Set on append for a run that was for left-over details only; stored as `facts_json.recovery_only`. */
  readonly recoveryOnly?: boolean;
  readonly recordsEmitted: number;
  /** Only set on append when the managed terminal event contained no count. */
  readonly recordsEmittedUnknown?: true;
  readonly reportedRecordsEmitted?: number | null;
  readonly runId?: string | null;
  /**
   * `run_history.scheduler_managed` — `true` for a run this connection's own
   * scheduler produced (including the legacy back-filled default; see
   * `db.ts`'s `scheduler_managed` migration). Distinguishes this connection's
   * own current evidence from a foreign/historical row when a reader must
   * decide whether a `local_device`-backed connection's run is authoritative.
   */
  readonly schedulerManaged?: boolean;
  readonly source: Record<string, unknown>;
  readonly startedAt: string;
  /**
   * Includes `"abandoned"` — the status restart reconciliation writes for a run
   * whose owning process died before terminalizing it (derived in
   * `run-history-writer.ts`, inserted by `lib/controller-boot.ts`). These rows
   * were always readable through this interface (28 in production); the union
   * simply did not admit the value it was already carrying.
   */
  readonly status: "abandoned" | "cancelled" | "failed" | "skipped" | "succeeded";
  readonly terminalReason?: string | null;
  readonly traceId?: string | null;
}

/**
 * Product-reader shape (`listLatestRunHistoryForProductByConnectionIds`):
 * the same record, but `status` additionally admits `"running"` — the
 * pre-terminal placeholder the generalized run-grain writer creates at
 * `run.started`, which scheduler-scoped readers filter out
 * (`status <> 'running'`) but product LIST readers need to compose the
 * live active-run/lease overlay (R9.2).
 */
export interface ProductRunHistoryRecord extends Omit<SchedulerRunHistoryRecord, "status"> {
  readonly status: SchedulerRunHistoryRecord["status"] | "running";
}

export interface SchedulerLastRunTimeRecord {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly last_run_time_ms: number;
  readonly updated_at: string;
}

// ─── Public store surface ───────────────────────────────────────────────────

// biome-ignore assist/source/useSortedInterfaceMembers: The interface is grouped by lifecycle concern, not alphabetically.
/** The scheduled failures newer than the newest scheduled success: how many, and when the first of them started. */
export interface ScheduledFailureStreak {
  readonly connectionId: string;
  readonly failures: number;
  /** `started_at` of the earliest-completing failed run after the last success, no earlier than that success completed: the instant the current streak began. */
  readonly since: string | null;
  /** `run_id` of the newest failed run in the streak: which run the streak ends at. */
  readonly latestRunId: string | null;
}

/** One run of one connection, as `historyImport` (lib/history-import.ts) and `sourceHold` (lib/source-hold.ts) read it. */
export interface HistoryImportRunRecord extends SourceRun {
  readonly connectorInstanceId: string;
}

// A restart is transparent to the retry schedule unless it cut off a
// question for the person. Do not look past that question or any refusal.
const interruptedReads = [...RESTART_TERMINAL_REASONS].filter(reason => reason !== CUT_WHILE_ASKING_REASON);

export interface SchedulerStore {
  // Scheduler run history + interval gate timestamps.
  appendRunHistory: (record: SchedulerRunHistoryRecord) => Promise<void> | void;
  /** The newest reading and the newest one that starts or carries a stint, in the order they were stored: a corrected clock changes nothing. */
  listDailySlotHistory?: (scope: SystemScope, connectorInstanceId: string) => Promise<readonly DailySlotHistoryRow[]> | readonly DailySlotHistoryRow[];
  /** Consume one slot on its actual preceding failure, if it is still the newest reading. */
  reserveDailySlot?: (scope: SystemScope, connectorInstanceId: string, runId: string, marker: DailySlotStart, previous?: DailySlotStart) => Promise<boolean> | boolean;

  // Schedule registry — semantic lifecycle verbs.
  createSchedule: (record: ScheduleCreate) => Promise<void> | void;

  // Active-run registry — semantic lifecycle verbs.
  /**
   * Atomically creates the durable source-event receipt and its active-run
   * admission. A replay returns the original receipt; a different identity
   * under the same source/event key is a conflict.
   */
  admitSourceWebhookRun?: (
    input: SourceWebhookRunAdmissionInput
  ) => Promise<SourceWebhookRunAdmission> | SourceWebhookRunAdmission;
  deleteActiveRun: (connectorInstanceId: string, runId: string) => Promise<void> | void;
  deleteSchedule: (connectorInstanceId: string) => Promise<void> | void;
  getActiveRun: (connectorInstanceId: string) => Promise<ActiveRunRecord | null> | ActiveRunRecord | null;
  getSourceWebhookRunReceipt?: (
    sourceId: string,
    eventId: string
  ) => Promise<SourceWebhookRunReceipt | null> | SourceWebhookRunReceipt | null;
  getLatestRunHistoryForConnection: (
    connectorInstanceId: string,
    status?: string | null
  ) => Promise<SchedulerRunHistoryRecord | null> | SchedulerRunHistoryRecord | null;
  /**
   * Product-reader (LIST/detail) single-connection fallback for callers
   * that did not pre-load the page batch — the newest run-history row of
   * EVERY kind (no `scheduler_managed` scope). Mirrors
   * `getLatestRunHistoryForConnection`'s role for
   * `listLatestRunHistoryForProductByConnectionIds`. R9.2.
   */
  getLatestRunHistoryForProductByConnectionId?: (
    connectorInstanceId: string,
    status?: string | null
  ) => Promise<ProductRunHistoryRecord | null> | ProductRunHistoryRecord | null;
  /**
   * Product-reader single-connection read of the newest TERMINAL/settled
   * run-history row — `status <> 'running'` at the SQL layer, mirroring
   * `getLatestRunHistoryForConnection`'s exclusion but WITHOUT the
   * `scheduler_managed` scope (every run kind, like the other product
   * readers). This is the health/failure classification authority
   * (`healthClassifyingRun`, ref-control.ts): distinct from
   * `getLatestRunHistoryForProductByConnectionId`, whose result may be a
   * live in-progress row that has not settled yet and therefore cannot
   * represent "the latest known failure/success". A `running` row with no
   * live lease (an orphan) is excluded here at the DB level even though
   * the JS-level `productRunHistoryToConnectorRunSummary` will eventually
   * map it to `failed` once read through the unfiltered reader — until a
   * maintenance sweep (or the next terminal write) resolves it, this falls
   * back to the last row that actually settled, which is a sound (if
   * temporarily stale) answer, never a fabricated one.
   */
  getLatestSettledRunHistoryForProductByConnectionId?: (
    connectorInstanceId: string,
    /** Leaves out rows that ended after this instant: the clock was set back since they were written. */
    endedBy?: string,
    /** If supplied, read attempts and these skips in insertion order, even after clock changes. */
    skipPrefix?: string
  ) => Promise<ProductRunHistoryRecord | null> | ProductRunHistoryRecord | null;
  /** Exact product run-history lookup fenced by the addressed connection. */
  getProductRunHistoryForConnectionRunId?: (
    connectorInstanceId: string,
    runId: string
  ) => Promise<ProductRunHistoryRecord | null> | ProductRunHistoryRecord | null;
  getSchedule: (connectorInstanceId: string) => Promise<ScheduleRecord | null> | ScheduleRecord | null;
  hasLegacySchedulerEventMarker?: (
    connectorId: string,
    connectorInstanceId: string,
    prefix: string,
    reasonClass: string,
    sinceCompletedAt: string | null
  ) => Promise<boolean> | boolean;
  listActiveRuns: () => Promise<readonly ActiveRunRecord[]> | readonly ActiveRunRecord[];
  listLastRunTimes: () => Promise<readonly SchedulerLastRunTimeRecord[]> | readonly SchedulerLastRunTimeRecord[];
  listLastRunTimesByConnectionIds?: (
    connectorInstanceIds: readonly string[]
  ) => Promise<readonly SchedulerLastRunTimeRecord[]> | readonly SchedulerLastRunTimeRecord[];
  listLatestRunHistoryByConnectionIds?: (
    connectorInstanceIds: readonly string[],
    status?: string | null
  ) => Promise<readonly SchedulerRunHistoryRecord[]> | readonly SchedulerRunHistoryRecord[];
  /**
   * Product-reader (LIST/detail) batch: the newest run-history row per
   * connection, EVERY run kind — no `scheduler_managed` scope, unlike
   * `listLatestRunHistoryByConnectionIds` (which stays scheduler-only per
   * §7/R7.5). Includes `running` rows (status not filtered to terminal)
   * so the caller can compose the live active-run/lease overlay; includes
   * `facts_json` so no per-run spine read is needed to build a full
   * `ConnectorRunSummary`. terminal-read-architecture-fable-0730.md §9/R9.2.
   */
  listLatestRunHistoryForProductByConnectionIds?: (
    connectorInstanceIds: readonly string[],
    status?: string | null
  ) => Promise<readonly ProductRunHistoryRecord[]> | readonly ProductRunHistoryRecord[];
  /**
   * Batch counterpart of {@link getLatestSettledRunHistoryForProductByConnectionId}:
   * the newest TERMINAL/settled (`status <> 'running'`) row per connection,
   * every run kind, no `scheduler_managed` scope. Used by
   * `loadConnectorSummaryProjectionDeps` (ref-control.ts) as the health/
   * failure classification authority for the whole page render.
   */
  listLatestSettledRunHistoryForProductByConnectionIds?: (
    connectorInstanceIds: readonly string[]
  ) => Promise<readonly ProductRunHistoryRecord[]> | readonly ProductRunHistoryRecord[];
  /**
   * The newest `HISTORY_IMPORT_ROWS` runs of each connection, every run kind and running rows included but not ticks
   * that started nothing (`skipped`), newest first within a connection, with only the facts that say whether an older
   * history is still coming in and whether the source may start by itself. Of a run's known gaps only those a person
   * can act on come back. Only connections `scope` may see answer.
   * Holds use "stored" to compare runs and sign-ins by insertion order even after a clock change.
   */
  listHistoryImportRuns?: (
    scope: StorageScope,
    connectorInstanceIds: readonly string[],
    order?: "time" | "stored"
  ) => Promise<readonly HistoryImportRunRecord[]> | readonly HistoryImportRunRecord[];
  listScheduledFailureStreaks?: (ids: readonly string[]) => Promise<readonly ScheduledFailureStreak[]> | readonly ScheduledFailureStreak[];
  /**
   * Scheduler-managed runs, oldest first. Without ids: the newest `limit` rows of the whole install, ticks that started
   * nothing included. With ids: the newest `limit` ended runs of each of those connections that read the source (not
   * the ones that only fetched left-over details), so a busy source cannot push another one's failures out of view.
   */
  listRunHistory: (
    limit: number,
    connectorInstanceIds?: readonly string[]
  ) => Promise<readonly SchedulerRunHistoryRecord[]> | readonly SchedulerRunHistoryRecord[];
  listSchedules: () => Promise<readonly ScheduleRecord[]> | readonly ScheduleRecord[];
  listSchedulesByConnectionIds?: (
    connectorInstanceIds: readonly string[]
  ) => Promise<readonly ScheduleRecord[]> | readonly ScheduleRecord[];
  /** Gives each listed schedule a fresh generation, invalidating the automatic runs admitted under the old one. */
  bumpScheduleGenerations?: (connectorInstanceIds: readonly string[]) => Promise<void> | void;
  /** Retries every generation change that failed to reach the database; throws while one still fails. */
  reconcileScheduleInvalidations?: () => Promise<void> | void;
  setScheduleEnabled: (connectorInstanceId: string, enabled: boolean, updatedAt: string) => Promise<void> | void;
  updateSchedule: (connectorInstanceId: string, patch: ScheduleUpdate) => Promise<void> | void;
  upsertActiveRun: (record: ActiveRunRecord) => Promise<boolean> | boolean;
  /** Clear one connection's owner cursor and claim its run in one transaction. */
  resetStateAndUpsertActiveRun?: (record: ActiveRunRecord) => Promise<boolean> | boolean;
  upsertLastRunTime: (
    connectorInstanceId: string,
    lastRunTimeMs: number,
    updatedAt: string,
    connectorId?: string
  ) => Promise<void> | void;
}

// SQLite's variable limit is configurable. Keep the page batch well below its
// historical 999 floor so a future query can add a small fixed bind set without
// coupling correctness to a deployment-specific compile option.
const SQLITE_CONNECTION_ID_BATCH_SIZE = 900;
// The summary page contract caps identity pages at 100. Keep PostgreSQL arrays
// at that accepted bound even if a future caller supplies a larger set.
const POSTGRES_CONNECTION_ID_BATCH_SIZE = 100;

function uniqueConnectionIds(connectorInstanceIds: readonly string[]): readonly string[] {
  return [...new Set(connectorInstanceIds)];
}

function connectionIdChunks(connectorInstanceIds: readonly string[]): readonly (readonly string[])[] {
  return connectionIdChunksOfSize(connectorInstanceIds, SQLITE_CONNECTION_ID_BATCH_SIZE);
}

function connectionIdChunksOfSize(
  connectorInstanceIds: readonly string[],
  chunkSize: number
): readonly (readonly string[])[] {
  const ids = uniqueConnectionIds(connectorInstanceIds);
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += chunkSize) {
    chunks.push(ids.slice(index, index + chunkSize));
  }
  return chunks;
}

function sqliteMembershipPlaceholders(ids: readonly string[]): string {
  return ids.map(() => "?").join(", ");
}

const SCHEDULER_RUN_HISTORY_COLUMNS = `
  id,
  connector_instance_id,
  connector_id,
  source_json,
  status,
  records_emitted,
  reported_records_emitted,
  checkpoint_summary_json,
  known_gaps_json,
  connector_error_json,
  run_id,
  trace_id,
  failure_reason,
  terminal_reason,
  started_at,
  completed_at,
  error,
  attempt,
  scheduler_managed`;

// Product-reader column set (run-history LIST cutover,
// terminal-read-architecture-fable-0730.md §9 / R9.2): adds `facts_json` so
// `toConnectorRunSummary`-equivalent product readers never need a
// per-run `readRunTerminalEventData` spine read on GET (G1).
const PRODUCT_RUN_HISTORY_COLUMNS = `${SCHEDULER_RUN_HISTORY_COLUMNS},
  facts_json,
  actor_type`;

/**
 * The newest `run_history` row of each listed connection, read by one index probe per connection.
 *
 * Ranking every row of every listed connection with a window function made the read grow with the
 * history (a source that has synced every 15 minutes for months has tens of thousands of rows), and
 * the Sources and Home lists ran it three times per load. A lateral probe reads one row per
 * connection from `idx_pg_run_history_instance_latest`, whose key is the ordering used here.
 * `filter` is a trusted SQL fragment over `run_history`'s own columns, never caller input.
 */
export function newestRunHistoryPerConnectionSql(filter: string): string {
  return `SELECT history.*
         FROM unnest($1::text[]) AS input(connector_instance_id)
         CROSS JOIN LATERAL (
           SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = input.connector_instance_id
             ${filter}
           ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
           LIMIT 1
         ) AS history
         ORDER BY history.connector_id ASC, history.connector_instance_id ASC`;
}

// ─── SQLite implementation ──────────────────────────────────────────────────

interface ScheduleSqliteRow {
  readonly owner_assisted?: 0 | 1 | boolean;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly created_at: string;
  readonly enabled: 0 | 1 | boolean;
  readonly generation: string;
  readonly interval_seconds: number;
  readonly jitter_seconds: number;
  readonly updated_at: string;
}

interface SchedulerRunHistoryRow extends Record<string, unknown> {
  readonly actor_type?: string | null;
  readonly attempt: number;
  readonly checkpoint_summary_json: unknown;
  readonly completed_at: string;
  readonly connector_error_json: unknown;
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly error: string | null;
  readonly facts_json?: unknown;
  readonly failure_reason: string | null;
  readonly known_gaps_json: unknown;
  readonly records_emitted: number;
  readonly reported_records_emitted: number | null;
  readonly run_id: string | null;
  readonly scheduler_managed?: 0 | 1 | boolean;
  readonly source_json: unknown;
  readonly started_at: string;
  readonly status: "cancelled" | "failed" | "running" | "skipped" | "succeeded";
  readonly terminal_reason: string | null;
  readonly trace_id: string | null;
}

/**
 * Schedules whose generation change failed to reach the database. The change is
 * what invalidates the automatic runs a stop left queued, so until it lands the
 * schedule is reported as `invalidationPending` and admission refuses it.
 */
function createPendingInvalidations() {
  const pending = new Set<string>();
  return {
    annotate(record: ScheduleRecord): ScheduleRecord {
      return pending.has(record.connector_instance_id) ? { ...record, invalidationPending: true } : record;
    },
    failed(ids: readonly string[]): void {
      for (const id of ids) {
        pending.add(id);
      }
    },
    ids: (): string[] => [...pending],
    landed(ids: readonly string[]): void {
      for (const id of ids) {
        pending.delete(id);
      }
    },
  };
}

function rowToScheduleRecord(row: ScheduleSqliteRow): ScheduleRecord {
  return {
    connector_id: row.connector_id,
    connector_instance_id: row.connector_instance_id,
    created_at: row.created_at,
    enabled: row.enabled === true || row.enabled === 1,
    ...(row.owner_assisted === true || row.owner_assisted === 1 ? { owner_assisted: true } : {}),
    generation: row.generation,
    interval_seconds: row.interval_seconds,
    jitter_seconds: row.jitter_seconds,
    updated_at: row.updated_at,
  };
}

function parseJsonValue(value: unknown, fallback: unknown): unknown {
  if (value === null || value === undefined) {
    return fallback;
  }
  if (typeof value === "string") {
    return JSON.parse(value);
  }
  return value;
}

function asObjectOrNull(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asObjectArray(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item)
  );
}

// Returns the wider product shape (status admits "running"); scheduler-
// scoped call sites narrow via `rowToRunHistoryRecord` below, relying on
// their own SQL `status <> 'running'` filter to make that narrowing sound.
function rowToProductRunHistoryRecord(row: SchedulerRunHistoryRow): ProductRunHistoryRecord {
  const record: ProductRunHistoryRecord = {
    ...(row.actor_type === undefined ? {} : { actorType: row.actor_type }),
    attempt: row.attempt,
    checkpointSummary: asObjectOrNull(parseJsonValue(row.checkpoint_summary_json, null)),
    completedAt: row.completed_at,
    connectorError: asObjectOrNull(parseJsonValue(row.connector_error_json, null)),
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    factsJson: row.facts_json === undefined ? null : asObjectOrNull(parseJsonValue(row.facts_json, null)),
    failureReason: row.failure_reason,
    knownGaps: asObjectArray(parseJsonValue(row.known_gaps_json, [])),
    recordsEmitted: row.records_emitted,
    reportedRecordsEmitted: row.reported_records_emitted,
    runId: row.run_id,
    schedulerManaged: row.scheduler_managed === true || row.scheduler_managed === 1,
    source: asObjectOrNull(parseJsonValue(row.source_json, {})) ?? {},
    startedAt: row.started_at,
    status: row.status,
    terminalReason: row.terminal_reason,
    traceId: row.trace_id,
  };
  return row.error === null ? record : { ...record, error: row.error };
}

// A new credential records the last run already present in the same write.
// This answers the ordering question even if the clock moved between the two.
// Keep NULL distinct from false. Only older credentials lack an ordering fact.
const SAVED_SINCE_RUN = `(
  SELECT credential.saved_after_run >= run_history.id
  FROM connector_instance_credentials AS credential
  WHERE credential.connector_instance_id = run_history.connector_instance_id
    AND credential.status = 'active'
) AS saved_since_run,`;

/**
 * One connection's newest runs, one probe of the latest (time) or inserted (hold) index. Asked once per
 * connection: ranking a page of connections in one statement would read every run they ever had.
 */
export function historyImportRunsSqliteQuery(scope: StorageScope, connectorInstanceId: string, order: "time" | "stored" = "time"): { readonly binds: readonly (number | string)[]; readonly sql: string } {
  const person = scope.kind === "system" ? { binds: [], sql: "TRUE" } : sqlitePersonConnectionFilter(scope);
  const sql = `SELECT ${order === "stored" ? SAVED_SINCE_RUN : ""} connector_instance_id, run_id, status, started_at, completed_at, failure_reason,
                 COALESCE(terminal_reason, failure_reason) AS terminal_reason, connector_error_json,
                 json_extract(facts_json, '$.history_continuation') AS history_continuation,
                 json_extract(facts_json, '$.asked_person') AS asked_person,
                 json_extract(facts_json, '$.asked_unanswered') AS asked_unanswered,
                 json_extract(facts_json, '$.checkpoint_commit_status') AS checkpoint_commit_status,
                 json_extract(facts_json, '$.ended_by') AS ended_by,
                 json_extract(facts_json, '$.recovery_only') AS recovery_only,
                 json_extract(facts_json, '$.recovery_streams') AS recovery_streams,
                 (SELECT json_group_array(json(gap.value))
                  FROM json_each(COALESCE(NULLIF(known_gaps_json, '[]'), json_extract(facts_json, '$.known_gaps'), '[]')) AS gap
                  WHERE CASE WHEN gap.type = 'object' THEN
                          json_extract(gap.value, '$.kind') = 'interaction_required'
                          OR json_extract(gap.value, '$.recovery_hint.action') IN ('manual_action_required', 'refresh_credentials')
                        END) AS known_gaps
          FROM run_history
          WHERE connector_instance_id = ? AND status <> 'skipped' AND ${person.sql}
          ORDER BY ${order === "stored" ? "" : "COALESCE(completed_at, started_at) DESC, "}id DESC
          LIMIT ?`;
  return { binds: [connectorInstanceId, ...person.binds, HISTORY_IMPORT_ROWS], sql };
}

/**
 * One connection's newest ended scheduler runs, one probe of the same index. Runs that only fetched left-over details
 * are left out: these rows are what the failure back-off counts, and such a run says nothing about reading the source.
 */
const SOURCE_RUN_HISTORY_SQL = `SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS}
  FROM run_history
  WHERE connector_instance_id = ? AND status NOT IN ('running', 'skipped') AND scheduler_managed
    AND json_extract(facts_json, '$.recovery_only') IS NOT 1
  ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
  LIMIT ?`;

/** Oldest first; rows that ended at one instant stay in the order they were written. */
function byEnd(left: SchedulerRunHistoryRow, right: SchedulerRunHistoryRow): number {
  return Date.parse(left.completed_at) - Date.parse(right.completed_at) || Number(left.id) - Number(right.id);
}

interface HistoryImportRow extends Record<string, unknown> {
  readonly asked_person: unknown;
  readonly asked_unanswered: unknown;
  readonly checkpoint_commit_status: string | null;
  readonly saved_since_run?: unknown;
  readonly completed_at: string | null;
  readonly connector_error_json: unknown;
  readonly connector_instance_id: string;
  readonly ended_by: unknown;
  readonly failure_reason: string | null;
  readonly history_continuation: unknown;
  readonly known_gaps: unknown;
  readonly recovery_only: unknown;
  readonly recovery_streams: unknown;
  readonly run_id: string | null;
  readonly started_at: string | null;
  readonly status: string;
  readonly terminal_reason: string | null;
}

function stringsOrNull(value: unknown): readonly string[] | null {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : null;
}

function rowToHistoryImportRun(row: HistoryImportRow): HistoryImportRunRecord {
  // SQLite's JSON reader gives 1 for true; PostgreSQL gives the JSON value.
  const yes = (value: unknown) => value === true || value === 1;
  return {
    askedPerson: yes(row.asked_person),
    askedUnanswered: yes(row.asked_unanswered),
    commitStatus: row.checkpoint_commit_status,
    ...(row.saved_since_run === null || row.saved_since_run === undefined ? {} : { savedSinceRun: yes(row.saved_since_run) }),
    completedAt: row.completed_at,
    connectorError: asObjectOrNull(parseJsonValue(row.connector_error_json, null)),
    connectorInstanceId: row.connector_instance_id,
    continuation: readHistoryContinuation(parseJsonValue(row.history_continuation, null)),
    endedBy: row.ended_by === "close" || row.ended_by === "crash" ? row.ended_by : null,
    failureReason: row.failure_reason,
    knownGaps: asObjectArray(parseJsonValue(row.known_gaps, [])),
    recoveryOnly: yes(row.recovery_only),
    recoveryStreams: stringsOrNull(parseJsonValue(row.recovery_streams, null)),
    runId: row.run_id,
    startedAt: row.started_at,
    status: row.status,
    terminalReason: row.terminal_reason,
  };
}

// Scheduler-scoped readers only ever see this row shape after their own
// SQL filters `status <> 'running'` — the cast is sound given that
// invariant, not a re-validation of it.
function rowToRunHistoryRecord(row: SchedulerRunHistoryRow): SchedulerRunHistoryRecord {
  return rowToProductRunHistoryRecord(row) as SchedulerRunHistoryRecord;
}

function serializeJson(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

/** The facts of a run that the scheduler alone knows about, because it failed before it started. */
function appendedFacts(record: SchedulerRunHistoryRecord): Record<string, unknown> | null {
  const ordinary = record.factsJson?.ordinary_schedule_read;
  const marker = readDailySlotStart(record.factsJson?.daily_slot_started);
  const facts = {
    ...(record.recoveryOnly ? { recovery_only: true } : {}),
    ...(typeof ordinary === "boolean" ? { ordinary_schedule_read: ordinary } : {}),
    ...(marker ? { daily_slot_started: storedDailySlotStart(marker) } : {}),
  };
  return Object.keys(facts).length > 0 ? facts : null;
}

function rowToDailySlotHistory(row: Record<string, unknown>): DailySlotHistoryRow {
  const facts = asObjectOrNull(parseJsonValue(row.facts_json, null));
  const ordinary = facts?.ordinary_schedule_read;
  return {
    runId: typeof row.run_id === "string" ? row.run_id : null,
    status: String(row.status),
    startedAt: typeof row.started_at === "string" ? row.started_at : null,
    completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
    triggerKind: typeof row.trigger_kind === "string" ? row.trigger_kind : null,
    recoveryOnly: facts?.recovery_only === true,
    ordinaryRead: row.actor_type === "runtime" && typeof ordinary === "boolean" ? ordinary : null,
    marker: row.actor_type === "runtime" ? readDailySlotStart(facts?.daily_slot_started) : null,
  };
}

function requireRunHistoryConnectorInstanceId(record: SchedulerRunHistoryRecord): string {
  if (typeof record.connectorInstanceId !== "string" || record.connectorInstanceId.trim().length === 0) {
    throw new Error(
      "SchedulerStore.appendRunHistory: new run history requires connectorInstanceId (non-empty immutable connector instance identity); do not fall back to connectorId."
    );
  }
  return record.connectorInstanceId;
}

function rejectEmptyRunHistoryRunId(record: SchedulerRunHistoryRecord): void {
  if (typeof record.runId === "string" && record.runId.trim().length === 0) {
    throw new Error(
      "SchedulerStore.appendRunHistory: runId must be non-empty when provided; do not persist an empty run_id."
    );
  }
}

function sourceWebhookReceiptMatches(receipt: SourceWebhookRunReceipt, input: SourceWebhookRunAdmissionInput): boolean {
  const { active_run: activeRun, source_event: sourceEvent } = input;
  return (
    receipt.source_id === sourceEvent.source_id &&
    receipt.event_id === sourceEvent.event_id &&
    receipt.body_hash === sourceEvent.body_hash &&
    receipt.connector_id === activeRun.connector_id &&
    receipt.connector_instance_id === (activeRun.connector_instance_id ?? activeRun.connector_id) &&
    receipt.owner_subject_id === sourceEvent.owner_subject_id &&
    receipt.action === sourceEvent.action
  );
}

function sourceWebhookReplayOutcome(
  receipt: SourceWebhookRunReceipt,
  input: SourceWebhookRunAdmissionInput
): Extract<SourceWebhookRunAdmission, { kind: "conflict" | "replay" }> {
  return sourceWebhookReceiptMatches(receipt, input) ? { kind: "replay", receipt } : { kind: "conflict", receipt };
}

function sourceWebhookReceiptInsertParameters(input: SourceWebhookRunAdmissionInput): (string | null)[] {
  const { active_run: activeRun, source_event: sourceEvent } = input;
  return [
    sourceEvent.source_id,
    sourceEvent.event_id,
    sourceEvent.body_hash,
    activeRun.connector_id,
    activeRun.connector_instance_id ?? activeRun.connector_id,
    sourceEvent.owner_subject_id,
    sourceEvent.action,
    activeRun.run_id,
    activeRun.trace_id,
    sourceEvent.automation_mode,
    sourceEvent.automation_summary,
    activeRun.started_at,
  ];
}

class SourceWebhookRunAdmissionActiveConflict extends Error {
  constructor() {
    super("A controller active run already exists for this connector instance.");
  }
}

function activeRunInsertParameters(record: ActiveRunRecord): (string | number)[] {
  return [
    record.connector_instance_id ?? record.connector_id,
    record.connector_id,
    record.run_id,
    record.trace_id,
    record.scenario_id,
    record.started_at,
    record.run_generation,
  ];
}

// A marker ("back-off started", "gave up") says that this was already announced in the current failure streak. It is
// a skipped row, which the scheduler's start-up read leaves out, so after a restart this probe is the only evidence.
function parseLegacyMarkerPayload(error: string | null, prefix: string): unknown | null {
  if (typeof error !== "string" || !error.startsWith(prefix)) {
    return null;
  }
  try {
    return JSON.parse(error.slice(prefix.length).trim());
  } catch {
    // A namespaced marker with a malformed/non-JSON suffix is not marker evidence.
    return null;
  }
}

function hasLegacyMarkerReason(payload: unknown, reasonClass: string): boolean {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  return (payload as { reason_class?: unknown }).reason_class === reasonClass;
}

function hasLegacyMarkerPayload(
  rows: Iterable<{ readonly error: string | null }>,
  prefix: string,
  reasonClass: string
): boolean {
  for (const row of rows) {
    if (hasLegacyMarkerReason(parseLegacyMarkerPayload(row.error, prefix), reasonClass)) {
      return true;
    }
  }
  return false;
}

export function createSqliteSchedulerStore(): SchedulerStore {
  const invalidations = createPendingInvalidations();
  function bumpGenerations(connectorInstanceIds: readonly string[]): void {
    const generation = randomUUID();
    try {
      for (const connectorInstanceId of connectorInstanceIds) {
        exec(referenceQueries.controllerBumpScheduleGeneration, [generation, connectorInstanceId]);
      }
    } catch (err) {
      invalidations.failed(connectorInstanceIds);
      throw err;
    }
    invalidations.landed(connectorInstanceIds);
  }
  // biome-ignore assist/source/useSortedKeys: Store verbs follow the lifecycle order documented by SchedulerStore.
  return {
    appendRunHistory(record) {
      const connectorInstanceId = requireRunHistoryConnectorInstanceId(record);
      rejectEmptyRunHistoryRunId(record);
      exec(referenceQueries.controllerInsertRunHistory, [
        connectorInstanceId,
        record.connectorId,
        JSON.stringify(record.source),
        record.status,
        historyCountParameter(record),
        record.reportedRecordsEmitted ?? null,
        serializeJson(record.checkpointSummary ?? null),
        JSON.stringify(record.knownGaps),
        serializeJson(record.connectorError ?? null),
        record.runId ?? null,
        record.traceId ?? null,
        record.failureReason ?? null,
        record.terminalReason ?? null,
        record.startedAt,
        record.completedAt,
        record.error ?? null,
        record.attempt,
        serializeJson(appendedFacts(record)),
        historyCountParameter(record),
      ]);
    },

    listDailySlotHistory(scope: SystemScope, connectorInstanceId) {
      requireSystemScope(scope);
      // REVIEWED-DYNAMIC: two bounded rows of one admitted connection, using durable insertion order.
      return [...iterateDynamicSqlAcknowledged<Record<string, unknown>>(
        `WITH latest AS (
           SELECT id, run_id, status, started_at, completed_at, trigger_kind, facts_json, actor_type FROM run_history
           WHERE connector_instance_id = ? AND status <> 'skipped' AND json_extract(facts_json, '$.recovery_only') IS NOT 1
             AND (status NOT IN ('failed','abandoned') OR COALESCE(terminal_reason, '') NOT IN (SELECT value FROM json_each(?)))
           ORDER BY id DESC LIMIT 1
         ), boundary AS (
           SELECT id, run_id, status, started_at, completed_at, trigger_kind, facts_json, actor_type FROM run_history
           WHERE connector_instance_id = ? AND status <> 'skipped' AND json_extract(facts_json, '$.recovery_only') IS NOT 1
             AND (status NOT IN ('failed','abandoned') OR COALESCE(terminal_reason, '') NOT IN (SELECT value FROM json_each(?)))
             AND (status = 'succeeded' OR trigger_kind = 'manual' OR (actor_type = 'runtime' AND json_extract(facts_json, '$.daily_slot_started') IS NOT NULL))
           ORDER BY id DESC LIMIT 1
         )
         SELECT * FROM latest UNION SELECT * FROM boundary ORDER BY id DESC`,
        [connectorInstanceId, JSON.stringify(interruptedReads), connectorInstanceId, JSON.stringify(interruptedReads)],
      )].map(rowToDailySlotHistory);
    },

    reserveDailySlot(scope: SystemScope, connectorInstanceId, runId, marker, previous) {
      requireSystemScope(scope);
      // REVIEWED-DYNAMIC: a conditional update of exactly the admitted connection's newest reading; no history row is created.
      const result = execDynamicSqlAcknowledged(
        `UPDATE run_history AS target SET facts_json = json_set(facts_json, '$.daily_slot_started', json(?))
         WHERE connector_instance_id = ? AND run_id = ? AND status = 'failed' AND actor_type = 'runtime'
           AND json_type(facts_json, '$.ordinary_schedule_read') = 'true'
           AND ((? IS NULL AND json_type(facts_json, '$.daily_slot_started') IS NULL)
             OR (json_extract(facts_json, '$.daily_slot_started.at') = ?
               AND COALESCE(json_extract(facts_json, '$.daily_slot_started.retryCount'), json_extract(facts_json, '$.daily_slot_started.count')) = ?
               AND json_extract(facts_json, '$.daily_slot_started.failureClass') = ?
               AND COALESCE(json_extract(facts_json, '$.daily_slot_started.claimAttempt'), 1) = ?))
           AND NOT EXISTS (SELECT 1 FROM run_history AS newer WHERE newer.connector_instance_id = target.connector_instance_id
             AND newer.id > target.id AND newer.status <> 'skipped' AND json_extract(newer.facts_json, '$.recovery_only') IS NOT 1
             AND (newer.status NOT IN ('failed','abandoned') OR COALESCE(newer.terminal_reason, '') NOT IN (SELECT value FROM json_each(?))))`,
        [JSON.stringify(storedDailySlotStart(marker, previous)), connectorInstanceId, runId,
          previous?.at ?? null, previous?.at ?? null, previous?.count ?? null, previous?.failureClass ?? null,
          previous?.claimAttempt ?? 1, JSON.stringify(interruptedReads)],
      );
      return Number(result.changes) === 1;
    },

    createSchedule(record) {
      const connectorInstanceId = record.connector_instance_id ?? record.connector_id;
      exec(referenceQueries.controllerInsertSchedule, [
        connectorInstanceId,
        record.connector_id,
        record.interval_seconds,
        record.jitter_seconds,
        record.enabled ? 1 : 0,
        record.created_at,
        record.updated_at,
        randomUUID(),
        record.owner_assisted ? 1 : 0,
      ]);
    },

    admitSourceWebhookRun(input) {
      try {
        return writeTransaction(() => {
          const existing = getOne<SourceWebhookRunReceipt>(referenceQueries.sourceWebhookRunsGetReceipt, [
            input.source_event.source_id,
            input.source_event.event_id,
          ]);
          if (existing) {
            return sourceWebhookReplayOutcome(existing, input);
          }

          const genericClaim = exec(referenceQueries.sourceWebhooksClaimEvent, [
            input.source_event.source_id,
            input.source_event.event_id,
            input.source_event.body_hash,
            input.source_event.received_at,
          ]);
          if (genericClaim.changes === 0) {
            return { kind: "generic_claim_exists" } as const;
          }

          exec(referenceQueries.sourceWebhookRunsInsertReceipt, sourceWebhookReceiptInsertParameters(input));
          const activeRun = exec(
            referenceQueries.controllerUpsertActiveRun,
            activeRunInsertParameters(input.active_run)
          );
          if (activeRun.changes === 0) {
            // Throwing rolls back the receipt too. A bare receipt without its
            // corresponding durable admission would make a retry lie.
            throw new SourceWebhookRunAdmissionActiveConflict();
          }
          return { kind: "admitted" } as const;
        });
      } catch (err) {
        if (err instanceof SourceWebhookRunAdmissionActiveConflict) {
          return { kind: "active_run_exists" } as const;
        }
        throw err;
      }
    },

    deleteActiveRun(connectorInstanceId, runId) {
      exec(referenceQueries.controllerDeleteActiveRun, [runId, connectorInstanceId, connectorInstanceId]);
    },

    deleteSchedule(connectorInstanceId) {
      exec(referenceQueries.controllerDeleteSchedule, [connectorInstanceId]);
    },

    getActiveRun(connectorInstanceId) {
      const rows = allowUnboundedReadAcknowledged<ActiveRunRecord>(referenceQueries.controllerListActiveRuns);
      const found = rows.find((row) => (row.connector_instance_id ?? row.connector_id) === connectorInstanceId);
      return found ?? null;
    },

    getSourceWebhookRunReceipt(sourceId, eventId) {
      return getOne<SourceWebhookRunReceipt>(referenceQueries.sourceWebhookRunsGetReceipt, [sourceId, eventId]) ?? null;
    },

    getLatestRunHistoryForConnection(connectorInstanceId, status = null) {
      const row = getOne<SchedulerRunHistoryRow>(referenceQueries.controllerGetLatestRunHistoryForConnection, [
        connectorInstanceId,
        status,
        status,
      ]);
      return row ? rowToRunHistoryRecord(row) : null;
    },

    getLatestRunHistoryForProductByConnectionId(connectorInstanceId, status = null) {
      // REVIEWED-DYNAMIC: single-connection fallback for the product
      // reader — no scheduler_managed scope, every run kind. Mirrors
      // get-latest-run-history-for-connection.sql minus that scope.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = ?
             AND (? IS NULL OR status = ?)
           ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
           LIMIT 1`,
          [connectorInstanceId, status, status]
        ),
      ].at(0);
      return row ? rowToProductRunHistoryRecord(row) : null;
    },

    getLatestSettledRunHistoryForProductByConnectionId(connectorInstanceId, endedBy, skipPrefix) {
      // REVIEWED-DYNAMIC: single-connection settled/terminal read for the
      // product reader — no scheduler_managed scope, `status <> 'running'`
      // excludes only the live in-progress placeholder.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = ?
             AND status <> 'running'
             AND (? IS NULL OR COALESCE(completed_at, started_at) <= ?)
             AND (? IS NULL OR status <> 'skipped' OR substr(error, 1, length(?)) = ?)
           ORDER BY ${skipPrefix === undefined ? "COALESCE(completed_at, started_at) DESC, " : ""}id DESC
           LIMIT 1`,
          [connectorInstanceId, endedBy ?? null, endedBy ?? null, skipPrefix ?? null, skipPrefix ?? null, skipPrefix ?? null]
        ),
      ].at(0);
      return row ? rowToProductRunHistoryRecord(row) : null;
    },

    getProductRunHistoryForConnectionRunId(connectorInstanceId, runId) {
      // REVIEWED-DYNAMIC: both values are bound; the fixed projection is the
      // existing product run-history reader. The composite predicate is the
      // identity fence because run_id is not globally unique.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = ?
             AND run_id = ?
           ORDER BY id DESC
           LIMIT 1`,
          [connectorInstanceId, runId]
        ),
      ].at(0);
      return row ? rowToProductRunHistoryRecord(row) : null;
    },

    getSchedule(connectorInstanceId) {
      const row = getOne<ScheduleSqliteRow>(referenceQueries.controllerGetScheduleByConnector, [connectorInstanceId]);
      return row ? invalidations.annotate(rowToScheduleRecord(row)) : null;
    },

    hasLegacySchedulerEventMarker(connectorId, connectorInstanceId, prefix, reasonClass, sinceCompletedAt) {
      return hasLegacyMarkerPayload(
        iterateDynamicSqlAcknowledged<{ error: string | null }>(
          // REVIEWED-DYNAMIC: legacy marker evidence is intentionally
          // uncapped; each candidate payload is parsed until a valid marker
          // is found, so a 500-row history window cannot hide evidence.
          `SELECT error FROM run_history
           WHERE connector_id = ? AND connector_instance_id = ? AND run_id IS NULL
             AND scheduler_managed AND substr(error, 1, length(?)) = ?
             AND (? IS NULL OR completed_at > ?)`,
          [connectorId, connectorInstanceId, prefix, prefix, sinceCompletedAt, sinceCompletedAt]
        ),
        prefix,
        reasonClass
      );
    },

    listActiveRuns() {
      // REVIEWED-BOUNDED: at most one row per configured connector instance.
      return allowUnboundedReadAcknowledged<ActiveRunRecord>(referenceQueries.controllerListActiveRuns);
    },

    listLastRunTimes() {
      return allowUnboundedReadAcknowledged<SchedulerLastRunTimeRecord>(
        referenceQueries.controllerListSchedulerLastRunTimes
      );
    },

    listLastRunTimesByConnectionIds(connectorInstanceIds) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const rows: SchedulerLastRunTimeRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; membership is a
        // page-scoped, fixed-fragment IN list with every connection id bound.
        rows.push(
          ...iterateDynamicSqlAcknowledged<SchedulerLastRunTimeRecord>(
            `SELECT connector_instance_id, connector_id, last_run_time_ms, updated_at
             FROM scheduler_last_run_times
             WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
             ORDER BY connector_id ASC, connector_instance_id ASC`,
            ids
          )
        );
      }
      return rows.sort(
        (left, right) =>
          left.connector_id.localeCompare(right.connector_id) ||
          left.connector_instance_id.localeCompare(right.connector_instance_id)
      );
    },

    listLatestRunHistoryByConnectionIds(connectorInstanceIds, status = null) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const rows: SchedulerRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; this ranks one
        // terminal/skip history row per bound page connection id. This is
        // the LIST last-run-facts batch fallback (ref-control.ts) and must
        // produce byte-identical output to before the generalized writer
        // landed — scoped to `scheduler_managed` so a manual/browser/
        // cancelled run's new row does not newly surface here (that
        // widening is a deliberate follow-up slice). `status <> 'running'`
        // excludes the started-but-not-yet-finalized rows the generalized
        // writer creates (openspec/changes/
        // generalize-run-history-write-authority).
        rows.push(
          ...[
            ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
              `SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS}
             FROM (
               SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS},
                 ROW_NUMBER() OVER (
                   PARTITION BY connector_instance_id
                   ORDER BY completed_at DESC, id DESC
                 ) AS row_rank
               FROM run_history
               WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
                 AND status <> 'running'
                 AND scheduler_managed
                 AND (? IS NULL OR status = ?)
            ) ranked
             WHERE row_rank = 1
             ORDER BY connector_id ASC, connector_instance_id ASC`,
              [...ids, status, status]
            ),
          ].map(rowToRunHistoryRecord)
        );
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    listLatestRunHistoryForProductByConnectionIds(connectorInstanceIds, status = null) {
      // REVIEWED-DYNAMIC: the helper takes the same already-bound page ids and
      // optional status as the previous ranking query, using one index seek
      // per id instead of reading every historical row.
      return connectionIdChunks(connectorInstanceIds).flatMap((ids) =>
        readLatestProductHistory<SchedulerRunHistoryRow>(
          iterateDynamicSqlAcknowledged, ids, PRODUCT_RUN_HISTORY_COLUMNS, status, false
        )
      ).map(rowToProductRunHistoryRecord).sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    listLatestSettledRunHistoryForProductByConnectionIds(connectorInstanceIds) {
      // The exact settled predicate is unchanged: every run kind other than
      // the live-running placeholder.
      return connectionIdChunks(connectorInstanceIds).flatMap((ids) =>
        readLatestProductHistory<SchedulerRunHistoryRow>(
          iterateDynamicSqlAcknowledged, ids, PRODUCT_RUN_HISTORY_COLUMNS, null, true
        )
      ).map(rowToProductRunHistoryRecord).sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    listHistoryImportRuns(scope, connectorInstanceIds, order = "time") {
      const rows: HistoryImportRunRecord[] = [];
      for (const id of uniqueConnectionIds(connectorInstanceIds)) {
        // REVIEWED-DYNAMIC: fixed filter and ordering choices only. The ids and limit are bound.
        const { binds, sql } = historyImportRunsSqliteQuery(scope, id, order);
        for (const row of iterateDynamicSqlAcknowledged<HistoryImportRow>(sql, binds)) {
          rows.push(rowToHistoryImportRun(row));
        }
      }
      return rows;
    },

    listScheduledFailureStreaks(connectorInstanceIds) {
      const rows: ScheduledFailureStreak[] = [];
      for (const ids of connectionIdChunks(connectorInstanceIds)) {
        // REVIEWED-DYNAMIC: same bound page ids, scheduler provenance and
        // recovery-only exclusion, with disjoint ranges after the last success.
        rows.push(...readScheduledFailureStreaks(iterateDynamicSqlAcknowledged, ids));
      }
      return rows;
    },

    listRunHistory(limit, connectorInstanceIds) {
      if (connectorInstanceIds) {
        return uniqueConnectionIds(connectorInstanceIds)
          .flatMap((id) => [...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(SOURCE_RUN_HISTORY_SQL, [id, limit])])
          .sort(byEnd)
          .map(rowToRunHistoryRecord);
      }
      return getMany<SchedulerRunHistoryRow>(referenceQueries.controllerListRunHistory, [], {
        limit,
      }).rows.map(rowToRunHistoryRecord);
    },

    listSchedules() {
      // REVIEWED-BOUNDED: connector_schedules holds at most one row per
      // configured connector instance; scan is bounded by instance count.
      const rows = allowUnboundedReadAcknowledged<ScheduleSqliteRow>(referenceQueries.controllerListSchedules);
      return rows.map(rowToScheduleRecord);
    },

    listSchedulesByConnectionIds(connectorInstanceIds) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const rows: ScheduleRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; membership is a
        // page-scoped, fixed-fragment IN list with every connection id bound.
        rows.push(
          ...[
            ...iterateDynamicSqlAcknowledged<ScheduleSqliteRow>(
              `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, owner_assisted, generation, created_at, updated_at
             FROM connector_schedules
             WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
             ORDER BY connector_id ASC, connector_instance_id ASC`,
              ids
            ),
          ].map(rowToScheduleRecord)
        );
      }
      return rows.sort(
        (left, right) =>
          left.connector_id.localeCompare(right.connector_id) ||
          left.connector_instance_id.localeCompare(right.connector_instance_id)
      );
    },

    bumpScheduleGenerations: bumpGenerations,

    reconcileScheduleInvalidations() {
      const ids = invalidations.ids();
      if (ids.length > 0) {
        bumpGenerations(ids);
      }
    },

    setScheduleEnabled(connectorInstanceId, enabled, updatedAt) {
      const flag = enabled ? 1 : 0;
      exec(referenceQueries.controllerUpdateScheduleEnabled, [flag, randomUUID(), flag, updatedAt, connectorInstanceId]);
    },

    updateSchedule(connectorInstanceId, patch) {
      const flag = patch.enabled ? 1 : 0;
      exec(referenceQueries.controllerUpdateSchedule, [
        patch.interval_seconds,
        patch.jitter_seconds,
        randomUUID(),
        flag,
        patch.owner_assisted ? 1 : 0,
        patch.updated_at,
        connectorInstanceId,
      ]);
    },

    upsertActiveRun(record) {
      return withConnectorLifecycleLockSync(connectorLifecycleDataDir(), record.connector_id, () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        // Fail closed: a live row already present for the connector instance
        // must preserve the incumbent row rather than replacing it.
        const result = exec(referenceQueries.controllerUpsertActiveRun, activeRunInsertParameters(record));
        return result.changes > 0;
      });
    },

    resetStateAndUpsertActiveRun(record) {
      const connectorInstanceId = record.connector_instance_id ?? record.connector_id;
      return withConnectorLifecycleLockSync(connectorLifecycleDataDir(), record.connector_id, () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        try {
          return writeTransaction(() => {
            exec(referenceQueries.controllerResetConnectorStateByInstance, [connectorInstanceId]);
            const result = exec(referenceQueries.controllerUpsertActiveRun, activeRunInsertParameters(record));
            if (result.changes === 0) throw new ActiveRunConflictRollback();
            return true;
          });
        } catch (error) {
          if (error instanceof ActiveRunConflictRollback) return false;
          throw error;
        }
      });
    },

    upsertLastRunTime(connectorInstanceId, lastRunTimeMs, updatedAt, connectorId = connectorInstanceId) {
      exec(referenceQueries.controllerUpsertSchedulerLastRunTime, [
        connectorInstanceId,
        connectorId,
        lastRunTimeMs,
        updatedAt,
      ]);
    },
  };
}

export function createPostgresSchedulerStore(): SchedulerStore {
  const invalidations = createPendingInvalidations();
  async function bumpGenerations(connectorInstanceIds: readonly string[]): Promise<void> {
    try {
      await postgresQuery("UPDATE connector_schedules SET generation = $1 WHERE connector_instance_id = ANY($2::text[])", [
        randomUUID(),
        [...connectorInstanceIds],
      ]);
    } catch (err) {
      invalidations.failed(connectorInstanceIds);
      throw err;
    }
    invalidations.landed(connectorInstanceIds);
  }
  // biome-ignore assist/source/useSortedKeys: Store verbs follow the lifecycle order documented by SchedulerStore.
  return {
    // `actor_type = 'runtime'`: the scheduler's own append is a server run by
    // construction (see insert-run-history.sql, the SQLite twin). An existing
    // value, the spine terminal event's actor, is kept; only a NULL is filled.
    async appendRunHistory(record) {
      const connectorInstanceId = requireRunHistoryConnectorInstanceId(record);
      rejectEmptyRunHistoryRunId(record);
      await postgresQuery(
        `INSERT INTO run_history(
           connector_instance_id,
           connector_id,
           source_json,
           status,
           records_emitted,
           reported_records_emitted,
           checkpoint_summary_json,
           known_gaps_json,
           connector_error_json,
           run_id,
           trace_id,
           failure_reason,
           terminal_reason,
           started_at,
           completed_at,
           error,
           attempt,
           facts_json,
           scheduler_managed,
           actor_type
         ) VALUES($1, $2, $3::jsonb, $4, COALESCE($5::integer, 0), $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, true, 'runtime')
         ON CONFLICT(run_id, connector_instance_id) WHERE run_id IS NOT NULL DO UPDATE SET
           source_json = excluded.source_json,
           status = excluded.status,
           records_emitted = COALESCE($5::integer, run_history.records_emitted),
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
           facts_json = CASE WHEN run_history.facts_json IS NULL THEN excluded.facts_json
             WHEN NOT (run_history.facts_json ? 'ordinary_schedule_read')
               AND jsonb_typeof(excluded.facts_json -> 'ordinary_schedule_read') = 'boolean'
               THEN jsonb_set(run_history.facts_json, '{ordinary_schedule_read}', excluded.facts_json -> 'ordinary_schedule_read')
             ELSE run_history.facts_json END,
           scheduler_managed = true,
           actor_type = COALESCE(run_history.actor_type, 'runtime')`,
        [
          connectorInstanceId,
          record.connectorId,
          JSON.stringify(record.source),
          record.status,
          historyCountParameter(record),
          record.reportedRecordsEmitted ?? null,
          serializeJson(record.checkpointSummary ?? null),
          JSON.stringify(record.knownGaps),
          serializeJson(record.connectorError ?? null),
          record.runId ?? null,
          record.traceId ?? null,
          record.failureReason ?? null,
          record.terminalReason ?? null,
          record.startedAt,
          record.completedAt,
          record.error ?? null,
          record.attempt,
          serializeJson(appendedFacts(record)),
        ]
      );
    },

    async listDailySlotHistory(scope: SystemScope, connectorInstanceId) {
      requireSystemScope(scope);
      const result = await postgresQuery(
        `WITH latest AS (
           SELECT id, run_id, status, started_at, completed_at, trigger_kind, facts_json, actor_type FROM run_history
           WHERE connector_instance_id = $1 AND status <> 'skipped' AND (facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
             AND (status NOT IN ('failed','abandoned') OR COALESCE(terminal_reason, '') <> ALL($2::text[]))
           ORDER BY id DESC LIMIT 1
         ), boundary AS (
           SELECT id, run_id, status, started_at, completed_at, trigger_kind, facts_json, actor_type FROM run_history
           WHERE connector_instance_id = $1 AND status <> 'skipped' AND (facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
             AND (status NOT IN ('failed','abandoned') OR COALESCE(terminal_reason, '') <> ALL($2::text[]))
             AND (status = 'succeeded' OR trigger_kind = 'manual' OR (actor_type = 'runtime' AND facts_json -> 'daily_slot_started' IS NOT NULL))
           ORDER BY id DESC LIMIT 1
         )
         SELECT * FROM latest UNION SELECT * FROM boundary ORDER BY id DESC`,
        [connectorInstanceId, interruptedReads],
      );
      return result.rows.map(rowToDailySlotHistory);
    },

    async reserveDailySlot(scope: SystemScope, connectorInstanceId, runId, marker, previous) {
      requireSystemScope(scope);
      const result = await postgresQuery(
        `UPDATE run_history AS target SET facts_json = jsonb_set(facts_json, '{daily_slot_started}', $1::jsonb)
         WHERE connector_instance_id = $2 AND run_id = $3 AND status = 'failed' AND actor_type = 'runtime'
           AND facts_json -> 'ordinary_schedule_read' = 'true'::jsonb
           AND (($4::text IS NULL AND NOT (facts_json ? 'daily_slot_started'))
             OR (facts_json #>> '{daily_slot_started,at}' = $4
               AND COALESCE(facts_json #>> '{daily_slot_started,retryCount}', facts_json #>> '{daily_slot_started,count}') = $5
               AND facts_json #>> '{daily_slot_started,failureClass}' = $6
               AND COALESCE(facts_json #>> '{daily_slot_started,claimAttempt}', '1') = $7))
           AND NOT EXISTS (SELECT 1 FROM run_history AS newer WHERE newer.connector_instance_id = target.connector_instance_id
             AND newer.id > target.id AND newer.status <> 'skipped' AND (newer.facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
             AND (newer.status NOT IN ('failed','abandoned') OR COALESCE(newer.terminal_reason, '') <> ALL($8::text[])))`,
        [JSON.stringify(storedDailySlotStart(marker, previous)), connectorInstanceId, runId,
          previous?.at ?? null, previous?.count ?? null, previous?.failureClass ?? null,
          previous?.claimAttempt ?? 1, interruptedReads],
      );
      return (result.rowCount ?? 0) === 1;
    },

    async createSchedule(record) {
      const connectorInstanceId = record.connector_instance_id ?? record.connector_id;
      await postgresQuery(
        `INSERT INTO connector_schedules(
           connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at, generation, owner_assisted
         ) VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          connectorInstanceId,
          record.connector_id,
          record.interval_seconds,
          record.jitter_seconds,
          record.enabled,
          record.created_at,
          record.updated_at,
          randomUUID(),
          record.owner_assisted ?? false,
        ]
      );
    },

    async admitSourceWebhookRun(input) {
      try {
        return await withPostgresTransaction(async (client) => {
          const genericClaim = await client.query(
            `INSERT INTO source_webhook_events(source_id, event_id, body_hash, received_at)
             VALUES($1, $2, $3, $4)
             ON CONFLICT(source_id, event_id) DO NOTHING`,
            [
              input.source_event.source_id,
              input.source_event.event_id,
              input.source_event.body_hash,
              input.source_event.received_at,
            ]
          );
          if ((genericClaim.rowCount ?? 0) === 0) {
            const existing = await client.query(
              `SELECT source_id, event_id, body_hash, connector_id, connector_instance_id, owner_subject_id,
                      action, run_id, trace_id, automation_mode, automation_summary, started_at
                 FROM source_webhook_run_receipts
                WHERE source_id = $1
                  AND event_id = $2`,
              [input.source_event.source_id, input.source_event.event_id]
            );
            const receipt = existing.rows[0] as SourceWebhookRunReceipt | undefined;
            return receipt ? sourceWebhookReplayOutcome(receipt, input) : ({ kind: "generic_claim_exists" } as const);
          }
          const insertedReceipt = await client.query(
            `INSERT INTO source_webhook_run_receipts(
               source_id,
               event_id,
               body_hash,
               connector_id,
               connector_instance_id,
               owner_subject_id,
               action,
               run_id,
               trace_id,
               automation_mode,
               automation_summary,
               started_at
             )
             VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             ON CONFLICT (source_id, event_id) DO NOTHING
             RETURNING source_id, event_id, body_hash, connector_id, connector_instance_id, owner_subject_id,
                       action, run_id, trace_id, automation_mode, automation_summary, started_at`,
            sourceWebhookReceiptInsertParameters(input)
          );
          if ((insertedReceipt.rowCount ?? 0) === 0) {
            const existing = await client.query(
              `SELECT source_id, event_id, body_hash, connector_id, connector_instance_id, owner_subject_id,
                      action, run_id, trace_id, automation_mode, automation_summary, started_at
                 FROM source_webhook_run_receipts
                WHERE source_id = $1
                  AND event_id = $2`,
              [input.source_event.source_id, input.source_event.event_id]
            );
            const receipt = existing.rows[0] as SourceWebhookRunReceipt | undefined;
            if (!receipt) {
              throw new Error("Source-webhook receipt conflict did not expose an incumbent receipt.");
            }
            return sourceWebhookReplayOutcome(receipt, input);
          }

          const activeRun = await client.query(
            `INSERT INTO controller_active_runs(
               connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
             ) VALUES($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (connector_instance_id) DO NOTHING`,
            activeRunInsertParameters(input.active_run)
          );
          if ((activeRun.rowCount ?? 0) === 0) {
            // The transaction rolls back the fresh receipt, preserving the
            // invariant that every receipt names a real durable admission.
            throw new SourceWebhookRunAdmissionActiveConflict();
          }
          return { kind: "admitted" } as const;
        });
      } catch (err) {
        if (err instanceof SourceWebhookRunAdmissionActiveConflict) {
          return { kind: "active_run_exists" } as const;
        }
        throw err;
      }
    },

    async deleteActiveRun(connectorInstanceId, runId) {
      await postgresQuery(
        `DELETE FROM controller_active_runs
         WHERE run_id = $1
           AND (
             connector_instance_id = $2
             OR (connector_instance_id IS NULL AND connector_id = $2)
           )`,
        [runId, connectorInstanceId]
      );
    },

    async deleteSchedule(connectorInstanceId) {
      await postgresQuery("DELETE FROM connector_schedules WHERE connector_instance_id = $1", [connectorInstanceId]);
    },

    async getActiveRun(connectorInstanceId) {
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
         FROM controller_active_runs
         WHERE connector_instance_id = $1`,
        [connectorInstanceId]
      );
      return result.rows[0] ? (result.rows[0] as ActiveRunRecord) : null;
    },

    async getSourceWebhookRunReceipt(sourceId, eventId) {
      const result = await postgresQuery(
        `SELECT source_id, event_id, body_hash, connector_id, connector_instance_id, owner_subject_id,
                action, run_id, trace_id, automation_mode, automation_summary, started_at
           FROM source_webhook_run_receipts
          WHERE source_id = $1
            AND event_id = $2`,
        [sourceId, eventId]
      );
      return result.rows[0] ? (result.rows[0] as SourceWebhookRunReceipt) : null;
    },

    async getLatestRunHistoryForConnection(connectorInstanceId, status = null) {
      const result = await postgresQuery(
        `SELECT
           id,
           connector_instance_id,
           connector_id,
           source_json,
           status,
           records_emitted,
           reported_records_emitted,
           checkpoint_summary_json,
           known_gaps_json,
           connector_error_json,
           run_id,
           trace_id,
           failure_reason,
           terminal_reason,
           started_at,
           completed_at,
           error,
           attempt,
           scheduler_managed
         FROM run_history
         WHERE connector_instance_id = $1
           AND status <> 'running'
           AND scheduler_managed
           AND ($2::text IS NULL OR status = $2)
         ORDER BY completed_at DESC, id DESC
         LIMIT 1`,
        [connectorInstanceId, status]
      );
      return result.rows[0] ? rowToRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getLatestRunHistoryForProductByConnectionId(connectorInstanceId, status = null) {
      const result = await postgresQuery(
        `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
         FROM run_history
         WHERE connector_instance_id = $1
           AND ($2::text IS NULL OR status = $2)
         ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
         LIMIT 1`,
        [connectorInstanceId, status]
      );
      return result.rows[0] ? rowToProductRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getLatestSettledRunHistoryForProductByConnectionId(connectorInstanceId, endedBy, skipPrefix) {
      const result = await postgresQuery(
        `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
         FROM run_history
         WHERE connector_instance_id = $1
           AND status <> 'running'
           AND ($2::text IS NULL OR COALESCE(completed_at, started_at) <= $2::text)
           AND ($3::text IS NULL OR status <> 'skipped' OR LEFT(error, LENGTH($3)) = $3)
         ORDER BY ${skipPrefix === undefined ? "COALESCE(completed_at, started_at) DESC, " : ""}id DESC
         LIMIT 1`,
        [connectorInstanceId, endedBy ?? null, skipPrefix ?? null]
      );
      return result.rows[0] ? rowToProductRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getProductRunHistoryForConnectionRunId(connectorInstanceId, runId) {
      const result = await postgresQuery(
        `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
         FROM run_history
         WHERE connector_instance_id = $1
           AND run_id = $2
         ORDER BY id DESC
         LIMIT 1`,
        [connectorInstanceId, runId]
      );
      return result.rows[0] ? rowToProductRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getSchedule(connectorInstanceId) {
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, owner_assisted, generation, created_at, updated_at
         FROM connector_schedules
         WHERE connector_instance_id = $1`,
        [connectorInstanceId]
      );
      return result.rows[0]
        ? invalidations.annotate(rowToScheduleRecord(result.rows[0] as ScheduleSqliteRow))
        : null;
    },

    async hasLegacySchedulerEventMarker(connectorId, connectorInstanceId, prefix, reasonClass, sinceCompletedAt) {
      const result = await postgresQuery(
        `SELECT error FROM run_history
         WHERE connector_id = $1 AND connector_instance_id = $2 AND run_id IS NULL
           AND scheduler_managed AND LEFT(error, LENGTH($3)) = $3
           AND ($4::text IS NULL OR completed_at > $4::text)`,
        [connectorId, connectorInstanceId, prefix, sinceCompletedAt]
      );
      return hasLegacyMarkerPayload(result.rows as Array<{ error: string | null }>, prefix, reasonClass);
    },

    async listActiveRuns() {
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
         FROM controller_active_runs
         ORDER BY connector_id, connector_instance_id`
      );
      return result.rows as ActiveRunRecord[];
    },

    async listLastRunTimes() {
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, last_run_time_ms, updated_at
         FROM scheduler_last_run_times
         ORDER BY connector_id, connector_instance_id`
      );
      return result.rows as SchedulerLastRunTimeRecord[];
    },

    async listLastRunTimesByConnectionIds(connectorInstanceIds) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: SchedulerLastRunTimeRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQuery(
          `SELECT times.connector_instance_id, times.connector_id, times.last_run_time_ms, times.updated_at
         FROM unnest($1::text[]) AS input(connector_instance_id)
         JOIN scheduler_last_run_times AS times USING (connector_instance_id)
         ORDER BY times.connector_id ASC, times.connector_instance_id ASC`,
          [ids]
        );
        rows.push(
          ...(result.rows as SchedulerLastRunTimeRecord[]).map((row) => ({
            ...row,
            last_run_time_ms: Number(row.last_run_time_ms),
          }))
        );
      }
      return rows.sort(
        (left, right) =>
          left.connector_id.localeCompare(right.connector_id) ||
          left.connector_instance_id.localeCompare(right.connector_instance_id)
      );
    },

    async listLatestRunHistoryByConnectionIds(connectorInstanceIds, status = null) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: SchedulerRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQuery(
          `WITH scoped_history AS (
           SELECT history.id,
                  history.connector_instance_id,
                  history.connector_id,
                  history.source_json,
                  history.status,
                  history.records_emitted,
                  history.reported_records_emitted,
                  history.checkpoint_summary_json,
                  history.known_gaps_json,
                  history.connector_error_json,
                  history.run_id,
                  history.trace_id,
                  history.failure_reason,
                  history.terminal_reason,
                  history.started_at,
                  history.completed_at,
                  history.error,
                  history.attempt,
                  history.scheduler_managed,
                  ROW_NUMBER() OVER (
                    PARTITION BY history.connector_instance_id
                    ORDER BY history.completed_at DESC, history.id DESC
                  ) AS row_rank
           FROM unnest($1::text[]) AS input(connector_instance_id)
           JOIN run_history AS history USING (connector_instance_id)
           WHERE history.status <> 'running'
             AND history.scheduler_managed
             AND ($2::text IS NULL OR history.status = $2)
         )
         SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS}
         FROM scoped_history
         WHERE row_rank = 1
         ORDER BY connector_id ASC, connector_instance_id ASC`,
          [ids, status]
        );
        rows.push(...(result.rows as SchedulerRunHistoryRow[]).map(rowToRunHistoryRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    async listLatestRunHistoryForProductByConnectionIds(connectorInstanceIds, status = null) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: ProductRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQueryWithoutJit(
          newestRunHistoryPerConnectionSql("AND ($2::text IS NULL OR status = $2)"),
          [ids, status]
        );
        rows.push(...(result.rows as SchedulerRunHistoryRow[]).map(rowToProductRunHistoryRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    async listLatestSettledRunHistoryForProductByConnectionIds(connectorInstanceIds) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: ProductRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQueryWithoutJit(
          newestRunHistoryPerConnectionSql("AND status <> 'running'"),
          [ids]
        );
        rows.push(...(result.rows as SchedulerRunHistoryRow[]).map(rowToProductRunHistoryRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    async listHistoryImportRuns(scope, connectorInstanceIds, order = "time") {
      const person = scope.kind === "system" ? null : postgresPersonConnectionFilter(scope, 3, "input.connector_instance_id");
      const rows: HistoryImportRunRecord[] = [];
      for (const ids of connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE)) {
        // With equality, PostgreSQL can drop the leading sort key and scan the global
        // primary key backwards for each connection. A single-value range keeps the
        // source first in the index order, even when its last run is far back.
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQueryWithoutJit(
          `SELECT history.*
           FROM unnest($1::text[]) AS input(connector_instance_id)
           CROSS JOIN LATERAL (
             SELECT ${order === "stored" ? SAVED_SINCE_RUN : ""} connector_instance_id, run_id, status, started_at, completed_at, failure_reason,
                    COALESCE(terminal_reason, failure_reason) AS terminal_reason, connector_error_json,
                    facts_json -> 'history_continuation' AS history_continuation,
                    facts_json -> 'asked_person' AS asked_person,
                    facts_json -> 'asked_unanswered' AS asked_unanswered,
                    facts_json ->> 'checkpoint_commit_status' AS checkpoint_commit_status,
                    facts_json ->> 'ended_by' AS ended_by,
                    facts_json -> 'recovery_only' AS recovery_only,
                    facts_json -> 'recovery_streams' AS recovery_streams,
                    jsonb_path_query_array(
                      COALESCE(NULLIF(known_gaps_json, '[]'::jsonb), facts_json -> 'known_gaps', '[]'::jsonb),
                      '$[*] ? (@.kind == "interaction_required" || @.recovery_hint.action == "manual_action_required" || @.recovery_hint.action == "refresh_credentials")'
                    ) AS known_gaps,
                    COALESCE(completed_at, started_at) AS ordered_at, id
             FROM run_history
             WHERE connector_instance_id BETWEEN input.connector_instance_id AND input.connector_instance_id
               AND status <> 'skipped'
             ORDER BY connector_instance_id, ${order === "stored" ? "" : "COALESCE(completed_at, started_at) DESC, "}id DESC
             LIMIT $2
           ) AS history
           WHERE ${person?.sql ?? "TRUE"}
           ORDER BY history.connector_instance_id ASC, ${order === "stored" ? "" : "history.ordered_at DESC, "}history.id DESC`,
          [ids, HISTORY_IMPORT_ROWS, ...(person ? [person.param] : [])]
        );
        rows.push(...(result.rows as HistoryImportRow[]).map(rowToHistoryImportRun));
      }
      return rows;
    },

    async listScheduledFailureStreaks(connectorInstanceIds) {
      const rows: ScheduledFailureStreak[] = [];
      for (const ids of connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE)) {
        // `since` is the start of the earliest-completing failure in the streak, never earlier than the success completed
        // (see the SQLite streak query for why MIN(started_at) was wrong for overlapping runs).
        // A streak is the scheduled failures newer than the newest scheduled success, in the order
        // `completed_at DESC, id DESC` (NULL completed_at first, as a descending sort puts it). Find that
        // success with one probe of `idx_pg_run_history_instance_completed`, then count only the rows after it:
        // the work follows the streak, not the history. Each UNION branch is one position of the success row
        // (none, dated, undated) so the planner can bound the count by index range.
        const newerFailures = (position: string) => `SELECT h.started_at, h.completed_at, h.id, h.run_id FROM run_history AS h
              WHERE h.connector_instance_id = input.connector_instance_id AND h.scheduler_managed AND h.status = 'failed'
                AND (h.facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
                AND ${position}`;
        const result = await postgresQueryWithoutJit(
          `SELECT input.connector_instance_id, streak.failures,
           CASE WHEN success.completed_at IS NOT NULL AND streak.first_started_at COLLATE "C" < success.completed_at COLLATE "C" THEN success.completed_at ELSE streak.first_started_at END AS since,
           streak.latest_run_id
         FROM unnest($1::text[]) AS input(connector_instance_id)
         LEFT JOIN LATERAL (
           SELECT completed_at, id FROM run_history
           WHERE connector_instance_id = input.connector_instance_id AND scheduler_managed AND status = 'succeeded'
             AND (facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
           ORDER BY completed_at DESC, id DESC
           LIMIT 1
         ) AS success ON true
         CROSS JOIN LATERAL (
           SELECT COUNT(*) AS failures, (ARRAY_AGG(newer.started_at ORDER BY newer.completed_at ASC NULLS LAST, newer.id ASC))[1] AS first_started_at, (ARRAY_AGG(newer.run_id ORDER BY newer.completed_at DESC, newer.id DESC))[1] AS latest_run_id FROM (
             ${newerFailures("success.id IS NULL")}
             UNION ALL
             ${newerFailures("success.completed_at IS NOT NULL AND (h.completed_at, h.id) > (success.completed_at, success.id)")}
             UNION ALL
             ${newerFailures("success.completed_at IS NOT NULL AND h.completed_at IS NULL")}
             UNION ALL
             ${newerFailures("success.id IS NOT NULL AND success.completed_at IS NULL AND h.completed_at IS NULL AND h.id > success.id")}
           ) AS newer
         ) AS streak
         WHERE streak.failures > 0`,
          [ids]
        );
        for (const row of result.rows) rows.push({ connectionId: String(row.connector_instance_id), failures: Number(row.failures), since: row.since === null || row.since === undefined ? null : String(row.since), latestRunId: row.latest_run_id === null || row.latest_run_id === undefined ? null : String(row.latest_run_id) });
      }
      return rows;
    },

    async listRunHistory(limit, connectorInstanceIds) {
      if (connectorInstanceIds) {
        const rows: SchedulerRunHistoryRow[] = [];
        for (const ids of connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE)) {
          // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
          const result = await postgresQueryWithoutJit(
            `SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS}
             FROM unnest($1::text[]) AS input(instance_id)
             CROSS JOIN LATERAL (
               SELECT * FROM run_history
               WHERE connector_instance_id = input.instance_id AND status NOT IN ('running', 'skipped') AND scheduler_managed
                 AND (facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
               ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
               LIMIT $2
             ) AS history`,
            [ids, limit]
          );
          rows.push(...(result.rows as SchedulerRunHistoryRow[]));
        }
        return rows.sort(byEnd).map(rowToRunHistoryRecord);
      }
      const boundedLimit = Math.max(1, Math.min(5000, Math.trunc(limit)));
      // A global top N can only contain rows in their own source's top N.
      // Step through the source keys in history itself: removed sources and
      // sources without a schedule still count. Until the index is ready use
      // one unrestricted window, never a scan of the whole table per source.
      const indexed = await isPostgresReadIndexValid("idx_pg_run_history_instance_completed");
      const result = await postgresQuery(
        `WITH RECURSIVE sources(instance) AS (
           (SELECT connector_instance_id FROM run_history WHERE $2::boolean ORDER BY connector_instance_id LIMIT 1)
           UNION ALL
           SELECT following.connector_instance_id
           FROM sources CROSS JOIN LATERAL (
             SELECT connector_instance_id FROM run_history
             WHERE connector_instance_id > sources.instance ORDER BY connector_instance_id LIMIT 1
           ) AS following
         ), newest AS (
           SELECT recent.*
           FROM (SELECT instance FROM sources UNION ALL SELECT NULL::text WHERE NOT $2) AS scope
           CROSS JOIN LATERAL (
             SELECT * FROM run_history
             WHERE (NOT $2 OR connector_instance_id = scope.instance)
               AND status <> 'running'
               AND scheduler_managed
               AND (facts_json -> 'recovery_only') IS DISTINCT FROM 'true'::jsonb
             ORDER BY completed_at DESC, id DESC
             LIMIT $1
           ) AS recent
           ORDER BY recent.completed_at DESC, recent.id DESC
           LIMIT $1
         )
         SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS}
         FROM newest
         ORDER BY completed_at ASC, id ASC`,
        [boundedLimit, indexed]
      );
      return (result.rows as SchedulerRunHistoryRow[]).map(rowToRunHistoryRecord);
    },

    async listSchedules() {
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, owner_assisted, generation, created_at, updated_at
         FROM connector_schedules
         ORDER BY connector_id, connector_instance_id`
      );
      return (result.rows as ScheduleSqliteRow[]).map(rowToScheduleRecord);
    },

    async listSchedulesByConnectionIds(connectorInstanceIds) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: ScheduleRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQuery(
          `SELECT schedules.connector_instance_id, schedules.connector_id,
                schedules.interval_seconds, schedules.jitter_seconds, schedules.enabled, schedules.owner_assisted, schedules.generation,
                schedules.created_at, schedules.updated_at
         FROM unnest($1::text[]) AS input(connector_instance_id)
         JOIN connector_schedules AS schedules USING (connector_instance_id)
         ORDER BY schedules.connector_id ASC, schedules.connector_instance_id ASC`,
          [ids]
        );
        rows.push(...(result.rows as ScheduleSqliteRow[]).map(rowToScheduleRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connector_id.localeCompare(right.connector_id) ||
          left.connector_instance_id.localeCompare(right.connector_instance_id)
      );
    },

    bumpScheduleGenerations: bumpGenerations,

    async reconcileScheduleInvalidations() {
      const ids = invalidations.ids();
      if (ids.length > 0) {
        await bumpGenerations(ids);
      }
    },

    async setScheduleEnabled(connectorInstanceId, enabled, updatedAt) {
      await postgresQuery(
        `UPDATE connector_schedules
         SET generation = CASE WHEN enabled IS DISTINCT FROM $1::boolean THEN $2 ELSE generation END,
             enabled = $1::boolean,
             updated_at = $3
         WHERE connector_instance_id = $4`,
        [enabled, randomUUID(), updatedAt, connectorInstanceId]
      );
    },

    async updateSchedule(connectorInstanceId, patch) {
      await postgresQuery(
        `UPDATE connector_schedules
         SET interval_seconds = $1,
             jitter_seconds = $2,
             generation = $3,
             enabled = $4::boolean, owner_assisted = $7,
             updated_at = $5
         WHERE connector_instance_id = $6`,
        [patch.interval_seconds, patch.jitter_seconds, randomUUID(), patch.enabled, patch.updated_at, connectorInstanceId, patch.owner_assisted ?? false]
      );
    },

    async upsertActiveRun(record) {
      return await withConnectorLifecycleLock(connectorLifecycleDataDir(), record.connector_id, async () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        const result = await postgresQuery(
          `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation)
         VALUES($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (connector_instance_id) DO NOTHING`,
          [
            record.connector_instance_id ?? record.connector_id,
            record.connector_id,
            record.run_id,
            record.trace_id,
            record.scenario_id,
            record.started_at,
            record.run_generation,
          ]
        );
        return (result.rowCount ?? 0) > 0;
      });
    },

    async resetStateAndUpsertActiveRun(record) {
      const connectorInstanceId = record.connector_instance_id ?? record.connector_id;
      return await withConnectorLifecycleLock(connectorLifecycleDataDir(), record.connector_id, async () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        try {
          await withPostgresTransaction(async (client) => {
            await client.query(
              "DELETE FROM connector_state WHERE connector_instance_id = $1 AND stream <> '$collection_scope'",
              [connectorInstanceId]
            );
            const result = await client.query(
              `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation)
               VALUES($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT (connector_instance_id) DO NOTHING`,
              activeRunInsertParameters(record)
            );
            if ((result.rowCount ?? 0) === 0) throw new ActiveRunConflictRollback();
          });
          return true;
        } catch (error) {
          if (error instanceof ActiveRunConflictRollback) return false;
          throw error;
        }
      });
    },

    async upsertLastRunTime(connectorInstanceId, lastRunTimeMs, updatedAt, connectorId = connectorInstanceId) {
      await postgresQuery(
        `INSERT INTO scheduler_last_run_times(connector_instance_id, connector_id, last_run_time_ms, updated_at)
         VALUES($1, $2, $3, $4)
         ON CONFLICT(connector_instance_id) DO UPDATE SET
           connector_id = EXCLUDED.connector_id,
           last_run_time_ms = EXCLUDED.last_run_time_ms,
           updated_at = EXCLUDED.updated_at`,
        [connectorInstanceId, connectorId, lastRunTimeMs, updatedAt]
      );
    },
  };
}

class ActiveRunConflictRollback extends Error {}

export function createSchedulerStore(): SchedulerStore {
  return isPostgresStorageBackend() ? createPostgresSchedulerStore() : createSqliteSchedulerStore();
}

/**
 * Gives every schedule a fresh generation. A process runs this once at start,
 * before anything is promoted from the browser-surface queue or dispatched.
 *
 * An automatic run may start only under the generation it was admitted with, so
 * this refuses every scheduled run a previous process left queued, whatever that
 * process managed to write before it died: a stop whose generation write failed
 * leaves no durable trace, and the new process's own memory of it is empty. The
 * refused runs are released and their schedules admit the work again at the next
 * tick. Manual runs carry no generation and keep their place.
 *
 * Throws when the write fails: the process must not start dispatching over
 * generations that dead work could still match.
 */
export async function invalidateAdmittedWorkAtBoot(store: SchedulerStore): Promise<void> {
  const ids = (await store.listSchedules()).map((schedule) => schedule.connector_instance_id);
  if (ids.length > 0) {
    await store.bumpScheduleGenerations?.(ids);
  }
}

let defaultStore: SchedulerStore | null = null;
let defaultStoreBackend: string | null = null;

export function getDefaultSchedulerStore(): SchedulerStore {
  const backend = getStorageBackendKind();
  if (!defaultStore || defaultStoreBackend !== backend) {
    defaultStore = createSchedulerStore();
    defaultStoreBackend = backend;
  }
  return defaultStore;
}
