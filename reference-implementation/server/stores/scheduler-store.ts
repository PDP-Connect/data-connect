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

import {
  allowUnboundedReadAcknowledged,
  exec,
  execDynamicSqlAcknowledged,
  getMany,
  getOne,
  iterateDynamicSqlAcknowledged,
  MAX_PAGE_LIMIT,
  referenceQueries,
  UnboundedReadError,
  writeTransaction,
} from "../../lib/db.ts";
import {
  assertConnectorLifecycleAvailable,
  connectorLifecycleDataDir,
  withConnectorLifecycleLock,
  withConnectorLifecycleLockSync,
} from "../connector-lifecycle-lock.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../owner-auth.ts";
import {
  type PersonScope,
  postgresPersonConnectionFilter,
  requirePersonScope,
  requireSystemScope,
  type SystemScope,
  sqlitePersonConnectionFilter,
} from "../person-scope.ts";
import {
  getStorageBackendKind,
  isPostgresStorageBackend,
  postgresQuery,
  postgresQueryWithoutJit,
  withPostgresTransaction,
} from "../postgres-storage.ts";
import { makeDefaultAccountConnectorInstanceId } from "./connector-instance-store.ts";

// ─── Domain records (public, semantic) ──────────────────────────────────────

export interface ScheduleRecord {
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
  readonly connector_id: string;
  readonly connector_instance_id?: string;
  readonly created_at: string;
  readonly enabled: boolean;
  readonly interval_seconds: number;
  readonly jitter_seconds: number;
  readonly updated_at: string;
}

export interface ScheduleUpdate {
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
  readonly recordsEmitted: number;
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

/** A schedule as an install-wide sweep reads it: with the owner its connection's row names, if it has one. */
export interface ScheduleOwnerRecord extends ScheduleRecord {
  /** `connector_instances.owner_subject_id`; `null` when the schedule's connection has no row there. */
  readonly connection_owner: string | null;
}

/**
 * Person entries take the `PersonScope` of the person whose connection it is
 * and touch only rows the person may see (`sqlitePersonConnectionFilter`).
 * Install-wide entries take a `SystemScope` and are named for the sweep that
 * calls them.
 */
export interface SchedulerStore {
  // Scheduler run history + interval gate timestamps.
  appendRunHistory: (scope: PersonScope, record: SchedulerRunHistoryRecord) => Promise<void> | void;

  // Schedule registry — semantic lifecycle verbs.
  createSchedule: (scope: PersonScope, record: ScheduleCreate) => Promise<void> | void;

  // Active-run registry — semantic lifecycle verbs.
  /**
   * Atomically creates the durable source-event receipt and its active-run
   * admission. A replay returns the original receipt; a different identity
   * under the same source/event key is a conflict. The receipt's owner must be
   * the scope's person.
   */
  admitSourceWebhookRun?: (
    scope: PersonScope,
    input: SourceWebhookRunAdmissionInput
  ) => Promise<SourceWebhookRunAdmission> | SourceWebhookRunAdmission;
  deleteActiveRun: (scope: PersonScope, connectorInstanceId: string, runId: string) => Promise<void> | void;
  deleteSchedule: (scope: PersonScope, connectorInstanceId: string) => Promise<void> | void;
  getActiveRun: (
    scope: PersonScope,
    connectorInstanceId: string
  ) => Promise<ActiveRunRecord | null> | ActiveRunRecord | null;
  getSourceWebhookRunReceipt?: (
    sourceId: string,
    eventId: string
  ) => Promise<SourceWebhookRunReceipt | null> | SourceWebhookRunReceipt | null;
  getLatestRunHistoryForConnection: (
    scope: PersonScope,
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
    scope: PersonScope,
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
    scope: PersonScope,
    connectorInstanceId: string
  ) => Promise<ProductRunHistoryRecord | null> | ProductRunHistoryRecord | null;
  /** Exact product run-history lookup fenced by the addressed connection. */
  getProductRunHistoryForConnectionRunId?: (
    scope: PersonScope,
    connectorInstanceId: string,
    runId: string
  ) => Promise<ProductRunHistoryRecord | null> | ProductRunHistoryRecord | null;
  getSchedule: (
    scope: PersonScope,
    connectorInstanceId: string
  ) => Promise<ScheduleRecord | null> | ScheduleRecord | null;
  hasLegacySchedulerEventMarker?: (
    scope: PersonScope,
    connectorId: string,
    connectorInstanceId: string,
    prefix: string,
    reasonClass: string,
    sinceCompletedAt: string | null
  ) => Promise<boolean> | boolean;
  /** The active runs of the connections the person may see. */
  listActiveRuns: (scope: PersonScope) => Promise<readonly ActiveRunRecord[]> | readonly ActiveRunRecord[];
  /** Every active-run claim on the install, for the sweeps at boot and for expired setup shells. */
  listAllActiveRuns: (system: SystemScope) => Promise<readonly ActiveRunRecord[]> | readonly ActiveRunRecord[];
  /**
   * Releases one active-run claim found by an install-wide sweep (the boot
   * release of claims a previous process left). The row holds no data of a
   * person; it only says a run is in flight.
   */
  releaseActiveRunClaim: (system: SystemScope, connectorInstanceId: string, runId: string) => Promise<void> | void;
  /** The last scheduled run times of the connections the person may see. */
  listLastRunTimes: (scope: PersonScope) => Promise<readonly SchedulerLastRunTimeRecord[]> | readonly SchedulerLastRunTimeRecord[];
  /** Every connection's last scheduled run time, for the scheduler's start. */
  listAllLastRunTimes: (
    system: SystemScope
  ) => Promise<readonly SchedulerLastRunTimeRecord[]> | readonly SchedulerLastRunTimeRecord[];
  listLastRunTimesByConnectionIds?: (
    scope: PersonScope,
    connectorInstanceIds: readonly string[]
  ) => Promise<readonly SchedulerLastRunTimeRecord[]> | readonly SchedulerLastRunTimeRecord[];
  listLatestRunHistoryByConnectionIds?: (
    scope: PersonScope,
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
    scope: PersonScope,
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
    scope: PersonScope,
    connectorInstanceIds: readonly string[]
  ) => Promise<readonly ProductRunHistoryRecord[]> | readonly ProductRunHistoryRecord[];
  listScheduledFailureStreaks?: (
    scope: PersonScope,
    ids: readonly string[]
  ) => Promise<readonly ScheduledFailureStreak[]> | readonly ScheduledFailureStreak[];
  /** The newest scheduled run history of the connections the person may see. */
  listRunHistory: (
    scope: PersonScope,
    limit: number
  ) => Promise<readonly SchedulerRunHistoryRecord[]> | readonly SchedulerRunHistoryRecord[];
  /** The newest scheduled run history across the install, for the scheduler's start. */
  listAllRunHistory: (
    system: SystemScope,
    limit: number
  ) => Promise<readonly SchedulerRunHistoryRecord[]> | readonly SchedulerRunHistoryRecord[];
  /** The schedules of the connections the person may see. */
  listSchedules: (scope: PersonScope) => Promise<readonly ScheduleRecord[]> | readonly ScheduleRecord[];
  /** Every schedule on the install with its connection's owner, for the scheduler and the boot sweeps. */
  listAllSchedules: (system: SystemScope) => Promise<readonly ScheduleOwnerRecord[]> | readonly ScheduleOwnerRecord[];
  listSchedulesByConnectionIds?: (
    scope: PersonScope,
    connectorInstanceIds: readonly string[]
  ) => Promise<readonly ScheduleRecord[]> | readonly ScheduleRecord[];
  /** Gives each listed schedule of the person a fresh generation, invalidating the automatic runs admitted under the old one. */
  bumpScheduleGenerations?: (scope: PersonScope, connectorInstanceIds: readonly string[]) => Promise<void> | void;
  /**
   * The same change made by install-wide work: at boot, and when a change that
   * failed is retried. It only replaces a random token, so it reads and changes
   * no person's data.
   */
  renewScheduleGenerations?: (system: SystemScope, connectorInstanceIds: readonly string[]) => Promise<void> | void;
  /** Retries every generation change that failed to reach the database; throws while one still fails. */
  reconcileScheduleInvalidations?: (system: SystemScope) => Promise<void> | void;
  setScheduleEnabled: (
    scope: PersonScope,
    connectorInstanceId: string,
    enabled: boolean,
    updatedAt: string
  ) => Promise<void> | void;
  updateSchedule: (scope: PersonScope, connectorInstanceId: string, patch: ScheduleUpdate) => Promise<void> | void;
  upsertActiveRun: (scope: PersonScope, record: ActiveRunRecord) => Promise<boolean> | boolean;
  /** Clear one connection's owner cursor and claim its run in one transaction. */
  resetStateAndUpsertActiveRun?: (scope: PersonScope, record: ActiveRunRecord) => Promise<boolean> | boolean;
  upsertLastRunTime: (
    scope: PersonScope,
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
 * Only connections the person may see are read: `$1` holds the connection ids and `$personParameterIndex`
 * holds the value `personParam` returns, the person's id.
 */
export function newestRunHistoryPerConnectionSql(
  scope: PersonScope,
  personParameterIndex: number,
  filter: string
): { readonly personParam: string; readonly sql: string } {
  const person = postgresPersonConnectionFilter(scope, personParameterIndex, "run_history.connector_instance_id");
  return {
    personParam: person.param,
    sql: `SELECT history.*
         FROM unnest($1::text[]) AS input(connector_instance_id)
         CROSS JOIN LATERAL (
           SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = input.connector_instance_id
             AND ${person.sql}
             ${filter}
           ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
           LIMIT 1
         ) AS history
         ORDER BY history.connector_id ASC, history.connector_instance_id ASC`,
  };
}

// ─── SQLite implementation ──────────────────────────────────────────────────

interface ScheduleSqliteRow {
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
 * The cursor delete a reset runs before it claims the run: the person's own
 * connection only, and never the owner-declared collection boundary. A test
 * runs it alone, because inside the reset a refused claim rolls it back and
 * would hide a missing owner filter.
 */
export function sqliteResetCursorsStatement(
  scope: PersonScope,
  connectorInstanceId: string
): { readonly binds: readonly string[]; readonly sql: string } {
  const person = sqlitePersonConnectionFilter(scope);
  return {
    binds: [connectorInstanceId, ...person.binds],
    sql: `DELETE FROM connector_state WHERE connector_instance_id = ? AND stream <> '$collection_scope' AND ${person.sql}`,
  };
}

/** The PostgreSQL form of `sqliteResetCursorsStatement`. */
export function postgresResetCursorsStatement(
  scope: PersonScope,
  connectorInstanceId: string
): { readonly params: readonly string[]; readonly sql: string } {
  const person = postgresPersonConnectionFilter(scope, 2);
  return {
    params: [connectorInstanceId, person.param],
    sql: `DELETE FROM connector_state WHERE connector_instance_id = $1 AND stream <> '$collection_scope' AND ${person.sql}`,
  };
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

// Scheduler-scoped readers only ever see this row shape after their own
// SQL filters `status <> 'running'` — the cast is sound given that
// invariant, not a re-validation of it.
function rowToRunHistoryRecord(row: SchedulerRunHistoryRow): SchedulerRunHistoryRecord {
  return rowToProductRunHistoryRecord(row) as SchedulerRunHistoryRecord;
}

function serializeJson(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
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

/** A person entry's write that the person filter refused: the connection is another person's. */
function refusedConnection(connectorInstanceId: string): Error {
  return new Error(`SchedulerStore: connection ${connectorInstanceId} belongs to another person`);
}

/** A source event admits a run for the person who owns the source, and for no one else. */
function requireSourceEventOwner(scope: PersonScope, input: SourceWebhookRunAdmissionInput): void {
  if (requirePersonScope(scope).personId !== input.source_event.owner_subject_id) {
    throw new TypeError("a source event's run is admitted only for the source's owner");
  }
}

function rowToScheduleOwnerRecord(
  row: ScheduleSqliteRow & { readonly connection_owner: string | null }
): ScheduleOwnerRecord {
  return { ...rowToScheduleRecord(row), connection_owner: row.connection_owner ?? null };
}

// Legacy scheduler markers were backfilled through the same default-account
// migration as the other scheduler rows. The marker probe must therefore use
// the representable default instance identity, not a nullable instance column.
function legacySchedulerDefaultInstanceId(connectorId: string): string {
  return makeDefaultAccountConnectorInstanceId(OWNER_AUTH_DEFAULT_SUBJECT_ID, connectorId);
}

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

/**
 * Claims one connection's run for the person: inserts the active-run row only
 * when the connection is not another person's, and never replaces a live row
 * (fail closed: the incumbent claim is kept).
 */
function sqliteActiveRunClaim(scope: PersonScope, record: ActiveRunRecord): { sql: string; binds: (string | number)[] } {
  const person = sqlitePersonConnectionFilter(scope, "?");
  return {
    binds: [...activeRunInsertParameters(record), record.connector_instance_id ?? record.connector_id, ...person.binds],
    sql: `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation)
          SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${person.sql}
          ON CONFLICT(connector_instance_id) DO NOTHING`,
  };
}

/** A legacy active-run row may name its connection only by `connector_id`; the filter reads the id the row is keyed by. */
const ACTIVE_RUN_CONNECTION = "COALESCE(connector_instance_id, connector_id)";

export function createSqliteSchedulerStore(): SchedulerStore {
  const invalidations = createPendingInvalidations();
  /** Writes one fresh generation to each listed schedule; `extraBinds` follow the id. Returns the ids the write changed. */
  function writeGenerations(connectorInstanceIds: readonly string[], sql: string, extraBinds: readonly string[]): string[] {
    const generation = randomUUID();
    const changed: string[] = [];
    try {
      for (const connectorInstanceId of connectorInstanceIds) {
        // REVIEWED-DYNAMIC: fixed text from this module; every value is bound.
        if (execDynamicSqlAcknowledged(sql, [generation, connectorInstanceId, ...extraBinds]).changes > 0) {
          changed.push(connectorInstanceId);
        }
      }
    } catch (err) {
      invalidations.failed(connectorInstanceIds);
      throw err;
    }
    return changed;
  }
  function renewGenerations(system: SystemScope, connectorInstanceIds: readonly string[]): void {
    requireSystemScope(system);
    writeGenerations(connectorInstanceIds, "UPDATE connector_schedules SET generation = ? WHERE connector_instance_id = ?", []);
    invalidations.landed(connectorInstanceIds);
  }
  // biome-ignore assist/source/useSortedKeys: Store verbs follow the lifecycle order documented by SchedulerStore.
  return {
    appendRunHistory(scope, record) {
      const connectorInstanceId = requireRunHistoryConnectorInstanceId(record);
      rejectEmptyRunHistoryRunId(record);
      const person = sqlitePersonConnectionFilter(scope, "?");
      // REVIEWED-DYNAMIC: the former insert-run-history.sql with the person filter; every value is bound.
      // A row written here is a server run by construction (`actor_type` 'runtime'); on conflict the row's
      // existing actor, the spine terminal event's, is kept and only a NULL is filled.
      const result = execDynamicSqlAcknowledged(
        `INSERT INTO run_history(
           connector_instance_id, connector_id, source_json, status, records_emitted, reported_records_emitted,
           checkpoint_summary_json, known_gaps_json, connector_error_json, run_id, trace_id, failure_reason,
           terminal_reason, started_at, completed_at, error, attempt, scheduler_managed, actor_type
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'runtime'
         WHERE ${person.sql}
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
           scheduler_managed = 1,
           actor_type = COALESCE(run_history.actor_type, 'runtime')`,
        [
          connectorInstanceId,
          record.connectorId,
          JSON.stringify(record.source),
          record.status,
          record.recordsEmitted,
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
          connectorInstanceId,
          ...person.binds,
        ]
      );
      if (result.changes === 0) {
        throw refusedConnection(connectorInstanceId);
      }
    },

    createSchedule(scope, record) {
      const connectorInstanceId = record.connector_instance_id ?? record.connector_id;
      const person = sqlitePersonConnectionFilter(scope, "?");
      // REVIEWED-DYNAMIC: the former insert-schedule.sql with the person filter; every value is bound.
      const result = execDynamicSqlAcknowledged(
        `INSERT INTO connector_schedules(
           connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at, generation
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${person.sql}`,
        [
          connectorInstanceId,
          record.connector_id,
          record.interval_seconds,
          record.jitter_seconds,
          record.enabled ? 1 : 0,
          record.created_at,
          record.updated_at,
          randomUUID(),
          connectorInstanceId,
          ...person.binds,
        ]
      );
      if (result.changes === 0) {
        throw refusedConnection(connectorInstanceId);
      }
    },

    admitSourceWebhookRun(scope, input) {
      requireSourceEventOwner(scope, input);
      const claim = sqliteActiveRunClaim(scope, input.active_run);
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
          // REVIEWED-DYNAMIC: built by sqliteActiveRunClaim; every value is bound.
          const activeRun = execDynamicSqlAcknowledged(claim.sql, claim.binds);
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

    deleteActiveRun(scope, connectorInstanceId, runId) {
      const person = sqlitePersonConnectionFilter(scope, ACTIVE_RUN_CONNECTION);
      // REVIEWED-DYNAMIC: the former delete-active-run.sql with the person filter; every value is bound.
      execDynamicSqlAcknowledged(
        `DELETE FROM controller_active_runs
         WHERE run_id = ?
           AND (connector_instance_id = ? OR (connector_instance_id IS NULL AND connector_id = ?))
           AND ${person.sql}`,
        [runId, connectorInstanceId, connectorInstanceId, ...person.binds]
      );
    },

    releaseActiveRunClaim(system: SystemScope, connectorInstanceId, runId) {
      requireSystemScope(system);
      exec(referenceQueries.controllerDeleteActiveRun, [runId, connectorInstanceId, connectorInstanceId]);
    },

    deleteSchedule(scope, connectorInstanceId) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: fixed text; every value is bound.
      execDynamicSqlAcknowledged(`DELETE FROM connector_schedules WHERE connector_instance_id = ? AND ${person.sql}`, [
        connectorInstanceId,
        ...person.binds,
      ]);
    },

    getActiveRun(scope, connectorInstanceId) {
      const person = sqlitePersonConnectionFilter(scope, ACTIVE_RUN_CONNECTION);
      // REVIEWED-DYNAMIC: the first claim in list-active-runs.sql order whose connection is this one.
      const row = [
        ...iterateDynamicSqlAcknowledged<ActiveRunRecord>(
          `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
           FROM controller_active_runs
           WHERE ${ACTIVE_RUN_CONNECTION} = ? AND ${person.sql}
           ORDER BY started_at ASC, connector_id ASC, connector_instance_id ASC
           LIMIT 1`,
          [connectorInstanceId, ...person.binds]
        ),
      ].at(0);
      return row ?? null;
    },

    getSourceWebhookRunReceipt(sourceId, eventId) {
      return getOne<SourceWebhookRunReceipt>(referenceQueries.sourceWebhookRunsGetReceipt, [sourceId, eventId]) ?? null;
    },

    getLatestRunHistoryForConnection(scope, connectorInstanceId, status = null) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: the former get-latest-run-history-for-connection.sql with the person filter.
      // Scoped to `scheduler_managed` rows so a manual or browser run's row does not surface here;
      // `status <> 'running'` excludes rows the run-history writer has started but not finished.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT id, connector_instance_id, connector_id, source_json, status, records_emitted,
                  reported_records_emitted, checkpoint_summary_json, known_gaps_json, connector_error_json,
                  run_id, trace_id, failure_reason, terminal_reason, started_at, completed_at, error, attempt
           FROM run_history
           WHERE connector_instance_id = ?
             AND status <> 'running'
             AND scheduler_managed
             AND (? IS NULL OR status = ?)
             AND ${person.sql}
           ORDER BY completed_at DESC, id DESC
           LIMIT 1`,
          [connectorInstanceId, status, status, ...person.binds]
        ),
      ].at(0);
      return row ? rowToRunHistoryRecord(row) : null;
    },

    getLatestRunHistoryForProductByConnectionId(scope, connectorInstanceId, status = null) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: single-connection fallback for the product
      // reader — no scheduler_managed scope, every run kind. Mirrors
      // get-latest-run-history-for-connection.sql minus that scope.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = ?
             AND (? IS NULL OR status = ?)
             AND ${person.sql}
           ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
           LIMIT 1`,
          [connectorInstanceId, status, status, ...person.binds]
        ),
      ].at(0);
      return row ? rowToProductRunHistoryRecord(row) : null;
    },

    getLatestSettledRunHistoryForProductByConnectionId(scope, connectorInstanceId) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: single-connection settled/terminal read for the
      // product reader — no scheduler_managed scope, `status <> 'running'`
      // excludes only the live in-progress placeholder.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = ?
             AND status <> 'running'
             AND ${person.sql}
           ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
           LIMIT 1`,
          [connectorInstanceId, ...person.binds]
        ),
      ].at(0);
      return row ? rowToProductRunHistoryRecord(row) : null;
    },

    getProductRunHistoryForConnectionRunId(scope, connectorInstanceId, runId) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: both values are bound; the fixed projection is the
      // existing product run-history reader. The composite predicate is the
      // identity fence because run_id is not globally unique.
      const row = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
          `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
           FROM run_history
           WHERE connector_instance_id = ?
             AND run_id = ?
             AND ${person.sql}
           ORDER BY id DESC
           LIMIT 1`,
          [connectorInstanceId, runId, ...person.binds]
        ),
      ].at(0);
      return row ? rowToProductRunHistoryRecord(row) : null;
    },

    getSchedule(scope, connectorInstanceId) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: the former get-schedule-by-connector.sql with the person filter.
      const row = [
        ...iterateDynamicSqlAcknowledged<ScheduleSqliteRow>(
          `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, generation, created_at, updated_at
           FROM connector_schedules
           WHERE connector_instance_id = ? AND ${person.sql}`,
          [connectorInstanceId, ...person.binds]
        ),
      ].at(0);
      return row ? invalidations.annotate(rowToScheduleRecord(row)) : null;
    },

    hasLegacySchedulerEventMarker(scope, connectorId, connectorInstanceId, prefix, reasonClass, sinceCompletedAt) {
      if (connectorInstanceId !== legacySchedulerDefaultInstanceId(connectorId)) {
        return false;
      }
      const person = sqlitePersonConnectionFilter(scope);
      return hasLegacyMarkerPayload(
        iterateDynamicSqlAcknowledged<{ error: string | null }>(
          // REVIEWED-DYNAMIC: legacy marker evidence is intentionally
          // uncapped; each candidate payload is parsed until a valid marker
          // is found, so a 500-row history window cannot hide evidence.
          `SELECT error FROM run_history
           WHERE connector_id = ? AND connector_instance_id = ? AND run_id IS NULL
             AND scheduler_managed AND substr(error, 1, length(?)) = ?
             AND (? IS NULL OR completed_at > ?)
             AND ${person.sql}`,
          [connectorId, connectorInstanceId, prefix, prefix, sinceCompletedAt, sinceCompletedAt, ...person.binds]
        ),
        prefix,
        reasonClass
      );
    },

    listActiveRuns(scope) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-BOUNDED: at most one row per configured connector instance.
      return [
        ...iterateDynamicSqlAcknowledged<ActiveRunRecord>(
          `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
           FROM controller_active_runs
           WHERE ${person.sql}
           ORDER BY started_at ASC, connector_id ASC, connector_instance_id ASC`,
          person.binds
        ),
      ];
    },

    listAllActiveRuns(system: SystemScope) {
      requireSystemScope(system);
      // REVIEWED-BOUNDED: at most one row per configured connector instance.
      return allowUnboundedReadAcknowledged<ActiveRunRecord>(referenceQueries.controllerListActiveRuns);
    },

    listLastRunTimes(scope) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-BOUNDED: one row per scheduled connection; bounded by connection count.
      return [
        ...iterateDynamicSqlAcknowledged<SchedulerLastRunTimeRecord>(
          `SELECT connector_instance_id, connector_id, last_run_time_ms, updated_at
           FROM scheduler_last_run_times
           WHERE ${person.sql}
           ORDER BY connector_id ASC, connector_instance_id ASC`,
          person.binds
        ),
      ];
    },

    listAllLastRunTimes(system: SystemScope) {
      requireSystemScope(system);
      return allowUnboundedReadAcknowledged<SchedulerLastRunTimeRecord>(
        referenceQueries.controllerListSchedulerLastRunTimes
      );
    },

    listLastRunTimesByConnectionIds(scope, connectorInstanceIds) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const person = sqlitePersonConnectionFilter(scope);
      const rows: SchedulerLastRunTimeRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; membership is a
        // page-scoped, fixed-fragment IN list with every connection id bound.
        rows.push(
          ...iterateDynamicSqlAcknowledged<SchedulerLastRunTimeRecord>(
            `SELECT connector_instance_id, connector_id, last_run_time_ms, updated_at
             FROM scheduler_last_run_times
             WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
               AND ${person.sql}
             ORDER BY connector_id ASC, connector_instance_id ASC`,
            [...ids, ...person.binds]
          )
        );
      }
      return rows.sort(
        (left, right) =>
          left.connector_id.localeCompare(right.connector_id) ||
          left.connector_instance_id.localeCompare(right.connector_instance_id)
      );
    },

    listLatestRunHistoryByConnectionIds(scope, connectorInstanceIds, status = null) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const person = sqlitePersonConnectionFilter(scope);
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
                 AND ${person.sql}
            ) ranked
             WHERE row_rank = 1
             ORDER BY connector_id ASC, connector_instance_id ASC`,
              [...ids, status, status, ...person.binds]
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

    listLatestRunHistoryForProductByConnectionIds(scope, connectorInstanceIds, status = null) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const person = sqlitePersonConnectionFilter(scope, "run_history.connector_instance_id");
      const rows: ProductRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; this ranks one
        // history row per bound page connection id, EVERY run kind (no
        // scheduler_managed filter). `status = null` includes `running`
        // rows so the caller can compose the live-lease overlay; a
        // non-null status (e.g. "succeeded") filters same as the
        // scheduler-scoped reader — a `running` row never matches a
        // non-null status filter, so the overlay is only reachable
        // through the unfiltered call.
        rows.push(
          ...[
            ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
              `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
             FROM (
               SELECT ${PRODUCT_RUN_HISTORY_COLUMNS},
                 ROW_NUMBER() OVER (
                   PARTITION BY connector_instance_id
                   ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
                 ) AS row_rank
               FROM run_history
               WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
                 AND (? IS NULL OR status = ?)
                 AND ${person.sql}
            ) ranked
             WHERE row_rank = 1
             ORDER BY connector_id ASC, connector_instance_id ASC`,
              [...ids, status, status, ...person.binds]
            ),
          ].map(rowToProductRunHistoryRecord)
        );
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    listLatestSettledRunHistoryForProductByConnectionIds(scope, connectorInstanceIds) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const person = sqlitePersonConnectionFilter(scope, "run_history.connector_instance_id");
      const rows: ProductRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; ranks one
        // TERMINAL/settled history row per bound page connection id, every
        // run kind (no scheduler_managed filter). `status <> 'running'`
        // excludes only the live in-progress placeholder.
        rows.push(
          ...[
            ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
              `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
             FROM (
               SELECT ${PRODUCT_RUN_HISTORY_COLUMNS},
                 ROW_NUMBER() OVER (
                   PARTITION BY connector_instance_id
                   ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
                 ) AS row_rank
               FROM run_history
               WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
                 AND status <> 'running'
                 AND ${person.sql}
            ) ranked
             WHERE row_rank = 1
             ORDER BY connector_id ASC, connector_instance_id ASC`,
              [...ids, ...person.binds]
            ),
          ].map(rowToProductRunHistoryRecord)
        );
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    listScheduledFailureStreaks(scope, connectorInstanceIds) {
      const person = sqlitePersonConnectionFilter(scope);
      const rows: ScheduledFailureStreak[] = [];
      for (const ids of connectionIdChunks(connectorInstanceIds)) {
        // REVIEWED-DYNAMIC: bound connection IDs scope this history query to the page.
        // Newest first with an undated settled run ahead of every dated one, the order PostgreSQL's DESC gives and the
        // PostgreSQL streak query spells out, so both engines read the same streak from the same history.
        // `since`: the start of the streak's earliest-completing failure (same order as the streak, so the last
        // position), never earlier than the last scheduled success completed. MIN(started_at) was wrong for
        // overlapping runs: a failure that began before the success and completed after it dated the streak back
        // to before the success, and a longer-running later failure could date it before the first one finished.
        const result = iterateDynamicSqlAcknowledged<{ connector_instance_id: string; failures: number; since: string | null; latest_run_id: string | null }>(`WITH ranked AS (
              SELECT connector_instance_id, status, started_at, run_id,
                ROW_NUMBER() OVER (PARTITION BY connector_instance_id ORDER BY completed_at DESC NULLS FIRST, id DESC) AS position,
                SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) OVER (PARTITION BY connector_instance_id ORDER BY completed_at DESC NULLS FIRST, id DESC ROWS UNBOUNDED PRECEDING) AS successes
              FROM run_history WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)}) AND scheduler_managed AND status <> 'running' AND ${person.sql}
            ), streak AS (SELECT * FROM ranked WHERE successes = 0 AND status = 'failed'),
            summary AS (
              SELECT connector_instance_id, COUNT(*) AS failures,
                (SELECT oldest.started_at FROM streak AS oldest WHERE oldest.connector_instance_id = streak.connector_instance_id ORDER BY oldest.position DESC LIMIT 1) AS first_started_at,
                (SELECT success.completed_at FROM run_history AS success WHERE success.connector_instance_id = streak.connector_instance_id AND success.scheduler_managed AND success.status = 'succeeded' ORDER BY success.completed_at DESC NULLS FIRST, success.id DESC LIMIT 1) AS success_completed_at,
                (SELECT newest.run_id FROM streak AS newest WHERE newest.connector_instance_id = streak.connector_instance_id ORDER BY newest.position LIMIT 1) AS latest_run_id
              FROM streak GROUP BY connector_instance_id
            )
            SELECT connector_instance_id, failures,
              CASE WHEN success_completed_at IS NOT NULL AND first_started_at < success_completed_at THEN success_completed_at ELSE first_started_at END AS since,
              latest_run_id
            FROM summary`, [...ids, ...person.binds]);
        for (const row of result) rows.push({ connectionId: row.connector_instance_id, failures: row.failures, since: row.since ?? null, latestRunId: row.latest_run_id ?? null });
      }
      return rows;
    },

    listRunHistory(scope, limit) {
      const person = sqlitePersonConnectionFilter(scope);
      // The same bound and the same rows, in the same order, as `getMany` over list-run-history.sql gives
      // (it asks for one row more than `limit` and drops the last when it gets them), for the connections the
      // person may see.
      if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_PAGE_LIMIT) {
        throw new UnboundedReadError(`listRunHistory requires 0 < limit <= ${MAX_PAGE_LIMIT} (got ${String(limit)}).`);
      }
      const fetchLimit = limit + 1;
      const rows = [
        ...iterateDynamicSqlAcknowledged<SchedulerRunHistoryRow>(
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
             attempt
           FROM (
             SELECT *
             FROM run_history
             WHERE status <> 'running'
               AND scheduler_managed
               AND ${person.sql}
             ORDER BY completed_at DESC, id DESC
             LIMIT ?
           )
           ORDER BY completed_at ASC, id ASC`,
          [...person.binds, fetchLimit]
        ),
      ];
      return (rows.length === fetchLimit ? rows.slice(0, limit) : rows).map(rowToRunHistoryRecord);
    },

    listAllRunHistory(system: SystemScope, limit) {
      requireSystemScope(system);
      return getMany<SchedulerRunHistoryRow>(referenceQueries.controllerListRunHistory, [], {
        limit,
      }).rows.map(rowToRunHistoryRecord);
    },

    listSchedules(scope) {
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-BOUNDED: connector_schedules holds at most one row per
      // configured connector instance; scan is bounded by instance count.
      return [
        ...iterateDynamicSqlAcknowledged<ScheduleSqliteRow>(
          `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, generation, created_at, updated_at
           FROM connector_schedules
           WHERE ${person.sql}
           ORDER BY connector_id ASC, connector_instance_id ASC`,
          person.binds
        ),
      ].map(rowToScheduleRecord);
    },

    listAllSchedules(system: SystemScope) {
      requireSystemScope(system);
      // REVIEWED-BOUNDED: connector_schedules holds at most one row per
      // configured connector instance; scan is bounded by instance count.
      return [
        ...iterateDynamicSqlAcknowledged<ScheduleSqliteRow & { readonly connection_owner: string | null }>(
          `SELECT schedules.connector_instance_id, schedules.connector_id, schedules.interval_seconds,
                  schedules.jitter_seconds, schedules.enabled, schedules.generation, schedules.created_at,
                  schedules.updated_at, connections.owner_subject_id AS connection_owner
           FROM connector_schedules AS schedules
           LEFT JOIN connector_instances AS connections
             ON connections.connector_instance_id = schedules.connector_instance_id
           ORDER BY schedules.connector_id ASC, schedules.connector_instance_id ASC`
        ),
      ].map(rowToScheduleOwnerRecord);
    },

    listSchedulesByConnectionIds(scope, connectorInstanceIds) {
      const chunks = connectionIdChunks(connectorInstanceIds);
      if (chunks.length === 0) {
        return [];
      }
      const person = sqlitePersonConnectionFilter(scope);
      const rows: ScheduleRecord[] = [];
      for (const ids of chunks) {
        // REVIEWED-DYNAMIC: SQLite has no bound array type; membership is a
        // page-scoped, fixed-fragment IN list with every connection id bound.
        rows.push(
          ...[
            ...iterateDynamicSqlAcknowledged<ScheduleSqliteRow>(
              `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, generation, created_at, updated_at
             FROM connector_schedules
             WHERE connector_instance_id IN (${sqliteMembershipPlaceholders(ids)})
               AND ${person.sql}
             ORDER BY connector_id ASC, connector_instance_id ASC`,
              [...ids, ...person.binds]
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

    bumpScheduleGenerations(scope, connectorInstanceIds) {
      const person = sqlitePersonConnectionFilter(scope);
      // The person's schedules only. A schedule this skips is not the person's,
      // so a change still pending for it stays pending.
      invalidations.landed(
        writeGenerations(
          connectorInstanceIds,
          `UPDATE connector_schedules SET generation = ? WHERE connector_instance_id = ? AND ${person.sql}`,
          person.binds
        )
      );
    },

    renewScheduleGenerations: renewGenerations,

    reconcileScheduleInvalidations(system: SystemScope) {
      requireSystemScope(system);
      const ids = invalidations.ids();
      if (ids.length > 0) {
        renewGenerations(system, ids);
      }
    },

    setScheduleEnabled(scope, connectorInstanceId, enabled, updatedAt) {
      const flag = enabled ? 1 : 0;
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: the former update-schedule-enabled.sql with the person filter. The
      // generation changes only when `enabled` flips.
      execDynamicSqlAcknowledged(
        `UPDATE connector_schedules
         SET generation = CASE WHEN enabled <> ? THEN ? ELSE generation END,
             enabled = ?,
             updated_at = ?
         WHERE connector_instance_id = ? AND ${person.sql}`,
        [flag, randomUUID(), flag, updatedAt, connectorInstanceId, ...person.binds]
      );
    },

    updateSchedule(scope, connectorInstanceId, patch) {
      const flag = patch.enabled ? 1 : 0;
      const person = sqlitePersonConnectionFilter(scope);
      // REVIEWED-DYNAMIC: the former update-schedule.sql with the person filter.
      execDynamicSqlAcknowledged(
        `UPDATE connector_schedules
         SET interval_seconds = ?, jitter_seconds = ?, generation = ?, enabled = ?, updated_at = ?
         WHERE connector_instance_id = ? AND ${person.sql}`,
        [
          patch.interval_seconds,
          patch.jitter_seconds,
          randomUUID(),
          flag,
          patch.updated_at,
          connectorInstanceId,
          ...person.binds,
        ]
      );
    },

    upsertActiveRun(scope, record) {
      const claim = sqliteActiveRunClaim(scope, record);
      return withConnectorLifecycleLockSync(connectorLifecycleDataDir(), record.connector_id, () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        // REVIEWED-DYNAMIC: built by sqliteActiveRunClaim; every value is bound.
        return execDynamicSqlAcknowledged(claim.sql, claim.binds).changes > 0;
      });
    },

    resetStateAndUpsertActiveRun(scope, record) {
      const reset = sqliteResetCursorsStatement(scope, record.connector_instance_id ?? record.connector_id);
      const claim = sqliteActiveRunClaim(scope, record);
      return withConnectorLifecycleLockSync(connectorLifecycleDataDir(), record.connector_id, () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        try {
          return writeTransaction(() => {
            // REVIEWED-DYNAMIC: the former reset-connector-state-by-instance.sql with the person filter.
            execDynamicSqlAcknowledged(reset.sql, reset.binds);
            // REVIEWED-DYNAMIC: built by sqliteActiveRunClaim; every value is bound.
            const result = execDynamicSqlAcknowledged(claim.sql, claim.binds);
            if (result.changes === 0) throw new ActiveRunConflictRollback();
            return true;
          });
        } catch (error) {
          if (error instanceof ActiveRunConflictRollback) return false;
          throw error;
        }
      });
    },

    upsertLastRunTime(scope, connectorInstanceId, lastRunTimeMs, updatedAt, connectorId = connectorInstanceId) {
      const person = sqlitePersonConnectionFilter(scope, "?");
      // REVIEWED-DYNAMIC: the former upsert-scheduler-last-run-time.sql with the person filter.
      const result = execDynamicSqlAcknowledged(
        `INSERT INTO scheduler_last_run_times(connector_instance_id, connector_id, last_run_time_ms, updated_at)
         SELECT ?, ?, ?, ? WHERE ${person.sql}
         ON CONFLICT(connector_instance_id) DO UPDATE SET
           connector_id = excluded.connector_id,
           last_run_time_ms = excluded.last_run_time_ms,
           updated_at = excluded.updated_at`,
        [connectorInstanceId, connectorId, lastRunTimeMs, updatedAt, connectorInstanceId, ...person.binds]
      );
      if (result.changes === 0) {
        throw refusedConnection(connectorInstanceId);
      }
    },
  };
}

/** The PostgreSQL form of `sqliteActiveRunClaim`, for `client.query` or `postgresQuery`. */
function postgresActiveRunClaim(scope: PersonScope, record: ActiveRunRecord): { sql: string; params: (string | number)[] } {
  const person = postgresPersonConnectionFilter(scope, 8, "$1::text");
  return {
    params: [...activeRunInsertParameters(record), person.param],
    sql: `INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation)
          SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::integer WHERE ${person.sql}
          ON CONFLICT (connector_instance_id) DO NOTHING`,
  };
}

export function createPostgresSchedulerStore(): SchedulerStore {
  const invalidations = createPendingInvalidations();
  async function renewGenerations(system: SystemScope, connectorInstanceIds: readonly string[]): Promise<void> {
    requireSystemScope(system);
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
    // construction (see the SQLite twin). An existing value, the spine
    // terminal event's actor, is kept; only a NULL is filled.
    async appendRunHistory(scope, record) {
      const connectorInstanceId = requireRunHistoryConnectorInstanceId(record);
      rejectEmptyRunHistoryRunId(record);
      const person = postgresPersonConnectionFilter(scope, 18, "$1::text");
      const result = await postgresQuery(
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
           scheduler_managed,
           actor_type
         )
         SELECT $1::text, $2::text, $3::jsonb, $4::text, $5::integer, $6::integer, $7::jsonb, $8::jsonb, $9::jsonb,
                $10::text, $11::text, $12::text, $13::text, $14::text, $15::text, $16::text, $17::integer, true, 'runtime'
         WHERE ${person.sql}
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
           scheduler_managed = true,
           actor_type = COALESCE(run_history.actor_type, 'runtime')`,
        [
          connectorInstanceId,
          record.connectorId,
          JSON.stringify(record.source),
          record.status,
          record.recordsEmitted,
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
          person.param,
        ]
      );
      if ((result.rowCount ?? 0) === 0) {
        throw refusedConnection(connectorInstanceId);
      }
    },

    async createSchedule(scope, record) {
      const connectorInstanceId = record.connector_instance_id ?? record.connector_id;
      const person = postgresPersonConnectionFilter(scope, 9, "$1::text");
      const result = await postgresQuery(
        `INSERT INTO connector_schedules(
           connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, created_at, updated_at, generation
         )
         SELECT $1::text, $2::text, $3::integer, $4::integer, $5::boolean, $6::text, $7::text, $8::text
         WHERE ${person.sql}`,
        [
          connectorInstanceId,
          record.connector_id,
          record.interval_seconds,
          record.jitter_seconds,
          record.enabled,
          record.created_at,
          record.updated_at,
          randomUUID(),
          person.param,
        ]
      );
      if ((result.rowCount ?? 0) === 0) {
        throw refusedConnection(connectorInstanceId);
      }
    },

    async admitSourceWebhookRun(scope, input) {
      requireSourceEventOwner(scope, input);
      const claim = postgresActiveRunClaim(scope, input.active_run);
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

          const activeRun = await client.query(claim.sql, claim.params);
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

    async deleteActiveRun(scope, connectorInstanceId, runId) {
      const person = postgresPersonConnectionFilter(scope, 3, ACTIVE_RUN_CONNECTION);
      await postgresQuery(
        `DELETE FROM controller_active_runs
         WHERE run_id = $1
           AND (
             connector_instance_id = $2
             OR (connector_instance_id IS NULL AND connector_id = $2)
           )
           AND ${person.sql}`,
        [runId, connectorInstanceId, person.param]
      );
    },

    async releaseActiveRunClaim(system: SystemScope, connectorInstanceId, runId) {
      requireSystemScope(system);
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

    async deleteSchedule(scope, connectorInstanceId) {
      const person = postgresPersonConnectionFilter(scope, 2);
      await postgresQuery(`DELETE FROM connector_schedules WHERE connector_instance_id = $1 AND ${person.sql}`, [
        connectorInstanceId,
        person.param,
      ]);
    },

    async getActiveRun(scope, connectorInstanceId) {
      const person = postgresPersonConnectionFilter(scope, 2);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
         FROM controller_active_runs
         WHERE connector_instance_id = $1 AND ${person.sql}`,
        [connectorInstanceId, person.param]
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

    async getLatestRunHistoryForConnection(scope, connectorInstanceId, status = null) {
      const person = postgresPersonConnectionFilter(scope, 3);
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
           AND ${person.sql}
         ORDER BY completed_at DESC, id DESC
         LIMIT 1`,
        [connectorInstanceId, status, person.param]
      );
      return result.rows[0] ? rowToRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getLatestRunHistoryForProductByConnectionId(scope, connectorInstanceId, status = null) {
      const person = postgresPersonConnectionFilter(scope, 3);
      const result = await postgresQuery(
        `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
         FROM run_history
         WHERE connector_instance_id = $1
           AND ($2::text IS NULL OR status = $2)
           AND ${person.sql}
         ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
         LIMIT 1`,
        [connectorInstanceId, status, person.param]
      );
      return result.rows[0] ? rowToProductRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getLatestSettledRunHistoryForProductByConnectionId(scope, connectorInstanceId) {
      const person = postgresPersonConnectionFilter(scope, 2);
      const result = await postgresQuery(
        `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
         FROM run_history
         WHERE connector_instance_id = $1
           AND status <> 'running'
           AND ${person.sql}
         ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
         LIMIT 1`,
        [connectorInstanceId, person.param]
      );
      return result.rows[0] ? rowToProductRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getProductRunHistoryForConnectionRunId(scope, connectorInstanceId, runId) {
      const person = postgresPersonConnectionFilter(scope, 3);
      const result = await postgresQuery(
        `SELECT ${PRODUCT_RUN_HISTORY_COLUMNS}
         FROM run_history
         WHERE connector_instance_id = $1
           AND run_id = $2
           AND ${person.sql}
         ORDER BY id DESC
         LIMIT 1`,
        [connectorInstanceId, runId, person.param]
      );
      return result.rows[0] ? rowToProductRunHistoryRecord(result.rows[0] as SchedulerRunHistoryRow) : null;
    },

    async getSchedule(scope, connectorInstanceId) {
      const person = postgresPersonConnectionFilter(scope, 2);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, generation, created_at, updated_at
         FROM connector_schedules
         WHERE connector_instance_id = $1 AND ${person.sql}`,
        [connectorInstanceId, person.param]
      );
      return result.rows[0]
        ? invalidations.annotate(rowToScheduleRecord(result.rows[0] as ScheduleSqliteRow))
        : null;
    },

    async hasLegacySchedulerEventMarker(scope, connectorId, connectorInstanceId, prefix, reasonClass, sinceCompletedAt) {
      if (connectorInstanceId !== legacySchedulerDefaultInstanceId(connectorId)) {
        return false;
      }
      const person = postgresPersonConnectionFilter(scope, 5);
      const result = await postgresQuery(
        `SELECT error FROM run_history
         WHERE connector_id = $1 AND connector_instance_id = $2 AND run_id IS NULL
           AND scheduler_managed AND LEFT(error, LENGTH($3)) = $3
           AND ($4::text IS NULL OR completed_at > $4::text)
           AND ${person.sql}`,
        [connectorId, connectorInstanceId, prefix, sinceCompletedAt, person.param]
      );
      return hasLegacyMarkerPayload(result.rows as Array<{ error: string | null }>, prefix, reasonClass);
    },

    async listActiveRuns(scope) {
      const person = postgresPersonConnectionFilter(scope, 1);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
         FROM controller_active_runs
         WHERE ${person.sql}
         ORDER BY connector_id, connector_instance_id`,
        [person.param]
      );
      return result.rows as ActiveRunRecord[];
    },

    async listAllActiveRuns(system: SystemScope) {
      requireSystemScope(system);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at, run_generation
         FROM controller_active_runs
         ORDER BY connector_id, connector_instance_id`
      );
      return result.rows as ActiveRunRecord[];
    },

    async listLastRunTimes(scope) {
      const person = postgresPersonConnectionFilter(scope, 1);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, last_run_time_ms, updated_at
         FROM scheduler_last_run_times
         WHERE ${person.sql}
         ORDER BY connector_id, connector_instance_id`,
        [person.param]
      );
      return result.rows as SchedulerLastRunTimeRecord[];
    },

    async listAllLastRunTimes(system: SystemScope) {
      requireSystemScope(system);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, last_run_time_ms, updated_at
         FROM scheduler_last_run_times
         ORDER BY connector_id, connector_instance_id`
      );
      return result.rows as SchedulerLastRunTimeRecord[];
    },

    async listLastRunTimesByConnectionIds(scope, connectorInstanceIds) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const person = postgresPersonConnectionFilter(scope, 2, "times.connector_instance_id");
      const rows: SchedulerLastRunTimeRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQuery(
          `SELECT times.connector_instance_id, times.connector_id, times.last_run_time_ms, times.updated_at
         FROM unnest($1::text[]) AS input(connector_instance_id)
         JOIN scheduler_last_run_times AS times USING (connector_instance_id)
         WHERE ${person.sql}
         ORDER BY times.connector_id ASC, times.connector_instance_id ASC`,
          [ids, person.param]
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

    async listLatestRunHistoryByConnectionIds(scope, connectorInstanceIds, status = null) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const person = postgresPersonConnectionFilter(scope, 3, "history.connector_instance_id");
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
             AND ${person.sql}
         )
         SELECT ${SCHEDULER_RUN_HISTORY_COLUMNS}
         FROM scoped_history
         WHERE row_rank = 1
         ORDER BY connector_id ASC, connector_instance_id ASC`,
          [ids, status, person.param]
        );
        rows.push(...(result.rows as SchedulerRunHistoryRow[]).map(rowToRunHistoryRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    async listLatestRunHistoryForProductByConnectionIds(scope, connectorInstanceIds, status = null) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: ProductRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const newest = newestRunHistoryPerConnectionSql(scope, 3, "AND ($2::text IS NULL OR status = $2)");
        const result = await postgresQueryWithoutJit(newest.sql, [ids, status, newest.personParam]);
        rows.push(...(result.rows as SchedulerRunHistoryRow[]).map(rowToProductRunHistoryRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    async listLatestSettledRunHistoryForProductByConnectionIds(scope, connectorInstanceIds) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const rows: ProductRunHistoryRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const newest = newestRunHistoryPerConnectionSql(scope, 2, "AND status <> 'running'");
        const result = await postgresQueryWithoutJit(newest.sql, [ids, newest.personParam]);
        rows.push(...(result.rows as SchedulerRunHistoryRow[]).map(rowToProductRunHistoryRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connectorId.localeCompare(right.connectorId) ||
          (left.connectorInstanceId ?? left.connectorId).localeCompare(right.connectorInstanceId ?? right.connectorId)
      );
    },

    async listScheduledFailureStreaks(scope, connectorInstanceIds) {
      const person = postgresPersonConnectionFilter(scope, 2, "input.connector_instance_id");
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
                AND ${position}`;
        const result = await postgresQueryWithoutJit(
          `SELECT input.connector_instance_id, streak.failures,
           CASE WHEN success.completed_at IS NOT NULL AND streak.first_started_at COLLATE "C" < success.completed_at COLLATE "C" THEN success.completed_at ELSE streak.first_started_at END AS since,
           streak.latest_run_id
         FROM unnest($1::text[]) AS input(connector_instance_id)
         LEFT JOIN LATERAL (
           SELECT completed_at, id FROM run_history
           WHERE connector_instance_id = input.connector_instance_id AND scheduler_managed AND status = 'succeeded'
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
         WHERE streak.failures > 0
           AND ${person.sql}`,
          [ids, person.param]
        );
        for (const row of result.rows) rows.push({ connectionId: String(row.connector_instance_id), failures: Number(row.failures), since: row.since === null || row.since === undefined ? null : String(row.since), latestRunId: row.latest_run_id === null || row.latest_run_id === undefined ? null : String(row.latest_run_id) });
      }
      return rows;
    },

    async listRunHistory(scope, limit) {
      const person = postgresPersonConnectionFilter(scope, 2);
      const boundedLimit = Math.max(1, Math.min(5000, Math.trunc(limit)));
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
         FROM (
           SELECT *
           FROM run_history
           WHERE status <> 'running'
             AND scheduler_managed
             AND ${person.sql}
           ORDER BY completed_at DESC, id DESC
           LIMIT $1
         ) rows
         ORDER BY completed_at ASC, id ASC`,
        [boundedLimit, person.param]
      );
      return (result.rows as SchedulerRunHistoryRow[]).map(rowToRunHistoryRecord);
    },

    async listAllRunHistory(system: SystemScope, limit) {
      requireSystemScope(system);
      const boundedLimit = Math.max(1, Math.min(5000, Math.trunc(limit)));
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
         FROM (
           SELECT *
           FROM run_history
           WHERE status <> 'running'
             AND scheduler_managed
           ORDER BY completed_at DESC, id DESC
           LIMIT $1
         ) rows
         ORDER BY completed_at ASC, id ASC`,
        [boundedLimit]
      );
      return (result.rows as SchedulerRunHistoryRow[]).map(rowToRunHistoryRecord);
    },

    async listSchedules(scope) {
      const person = postgresPersonConnectionFilter(scope, 1);
      const result = await postgresQuery(
        `SELECT connector_instance_id, connector_id, interval_seconds, jitter_seconds, enabled, generation, created_at, updated_at
         FROM connector_schedules
         WHERE ${person.sql}
         ORDER BY connector_id, connector_instance_id`,
        [person.param]
      );
      return (result.rows as ScheduleSqliteRow[]).map(rowToScheduleRecord);
    },

    async listAllSchedules(system: SystemScope) {
      requireSystemScope(system);
      const result = await postgresQuery(
        `SELECT schedules.connector_instance_id, schedules.connector_id, schedules.interval_seconds,
                schedules.jitter_seconds, schedules.enabled, schedules.generation, schedules.created_at,
                schedules.updated_at, connections.owner_subject_id AS connection_owner
         FROM connector_schedules AS schedules
         LEFT JOIN connector_instances AS connections
           ON connections.connector_instance_id = schedules.connector_instance_id
         ORDER BY schedules.connector_id, schedules.connector_instance_id`
      );
      return (result.rows as (ScheduleSqliteRow & { readonly connection_owner: string | null })[]).map(
        rowToScheduleOwnerRecord
      );
    },

    async listSchedulesByConnectionIds(scope, connectorInstanceIds) {
      const chunks = connectionIdChunksOfSize(connectorInstanceIds, POSTGRES_CONNECTION_ID_BATCH_SIZE);
      if (chunks.length === 0) {
        return [];
      }
      const person = postgresPersonConnectionFilter(scope, 2, "schedules.connector_instance_id");
      const rows: ScheduleRecord[] = [];
      for (const ids of chunks) {
        // biome-ignore lint/performance/noAwaitInLoops: bounded chunks preserve deterministic result order.
        const result = await postgresQuery(
          `SELECT schedules.connector_instance_id, schedules.connector_id,
                schedules.interval_seconds, schedules.jitter_seconds, schedules.enabled, schedules.generation,
                schedules.created_at, schedules.updated_at
         FROM unnest($1::text[]) AS input(connector_instance_id)
         JOIN connector_schedules AS schedules USING (connector_instance_id)
         WHERE ${person.sql}
         ORDER BY schedules.connector_id ASC, schedules.connector_instance_id ASC`,
          [ids, person.param]
        );
        rows.push(...(result.rows as ScheduleSqliteRow[]).map(rowToScheduleRecord));
      }
      return rows.sort(
        (left, right) =>
          left.connector_id.localeCompare(right.connector_id) ||
          left.connector_instance_id.localeCompare(right.connector_instance_id)
      );
    },

    async bumpScheduleGenerations(scope, connectorInstanceIds) {
      const person = postgresPersonConnectionFilter(scope, 3);
      let changed: string[];
      try {
        const result = await postgresQuery(
          `UPDATE connector_schedules SET generation = $1
           WHERE connector_instance_id = ANY($2::text[]) AND ${person.sql}
           RETURNING connector_instance_id`,
          [randomUUID(), [...connectorInstanceIds], person.param]
        );
        changed = (result.rows as { connector_instance_id: string }[]).map((row) => row.connector_instance_id);
      } catch (err) {
        invalidations.failed(connectorInstanceIds);
        throw err;
      }
      // The person's schedules only. A schedule this skips is not the person's,
      // so a change still pending for it stays pending.
      invalidations.landed(changed);
    },

    renewScheduleGenerations: renewGenerations,

    async reconcileScheduleInvalidations(system: SystemScope) {
      requireSystemScope(system);
      const ids = invalidations.ids();
      if (ids.length > 0) {
        await renewGenerations(system, ids);
      }
    },

    async setScheduleEnabled(scope, connectorInstanceId, enabled, updatedAt) {
      const person = postgresPersonConnectionFilter(scope, 5);
      await postgresQuery(
        `UPDATE connector_schedules
         SET generation = CASE WHEN enabled IS DISTINCT FROM $1::boolean THEN $2 ELSE generation END,
             enabled = $1::boolean,
             updated_at = $3
         WHERE connector_instance_id = $4 AND ${person.sql}`,
        [enabled, randomUUID(), updatedAt, connectorInstanceId, person.param]
      );
    },

    async updateSchedule(scope, connectorInstanceId, patch) {
      const person = postgresPersonConnectionFilter(scope, 7);
      await postgresQuery(
        `UPDATE connector_schedules
         SET interval_seconds = $1,
             jitter_seconds = $2,
             generation = $3,
             enabled = $4::boolean,
             updated_at = $5
         WHERE connector_instance_id = $6 AND ${person.sql}`,
        [
          patch.interval_seconds,
          patch.jitter_seconds,
          randomUUID(),
          patch.enabled,
          patch.updated_at,
          connectorInstanceId,
          person.param,
        ]
      );
    },

    async upsertActiveRun(scope, record) {
      const claim = postgresActiveRunClaim(scope, record);
      return await withConnectorLifecycleLock(connectorLifecycleDataDir(), record.connector_id, async () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        const result = await postgresQuery(claim.sql, claim.params);
        return (result.rowCount ?? 0) > 0;
      });
    },

    async resetStateAndUpsertActiveRun(scope, record) {
      const reset = postgresResetCursorsStatement(scope, record.connector_instance_id ?? record.connector_id);
      const claim = postgresActiveRunClaim(scope, record);
      return await withConnectorLifecycleLock(connectorLifecycleDataDir(), record.connector_id, async () => {
        assertConnectorLifecycleAvailable(connectorLifecycleDataDir(), record.connector_id);
        try {
          await withPostgresTransaction(async (client) => {
            await client.query(reset.sql, [...reset.params]);
            const result = await client.query(claim.sql, claim.params);
            if ((result.rowCount ?? 0) === 0) throw new ActiveRunConflictRollback();
          });
          return true;
        } catch (error) {
          if (error instanceof ActiveRunConflictRollback) return false;
          throw error;
        }
      });
    },

    async upsertLastRunTime(scope, connectorInstanceId, lastRunTimeMs, updatedAt, connectorId = connectorInstanceId) {
      const person = postgresPersonConnectionFilter(scope, 5, "$1::text");
      const result = await postgresQuery(
        `INSERT INTO scheduler_last_run_times(connector_instance_id, connector_id, last_run_time_ms, updated_at)
         SELECT $1::text, $2::text, $3::bigint, $4::text WHERE ${person.sql}
         ON CONFLICT(connector_instance_id) DO UPDATE SET
           connector_id = EXCLUDED.connector_id,
           last_run_time_ms = EXCLUDED.last_run_time_ms,
           updated_at = EXCLUDED.updated_at`,
        [connectorInstanceId, connectorId, lastRunTimeMs, updatedAt, person.param]
      );
      if ((result.rowCount ?? 0) === 0) {
        throw refusedConnection(connectorInstanceId);
      }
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
export async function invalidateAdmittedWorkAtBoot(store: SchedulerStore, system: SystemScope): Promise<void> {
  const ids = (await store.listAllSchedules(system)).map((schedule) => schedule.connector_instance_id);
  if (ids.length > 0) {
    await store.renewScheduleGenerations?.(system, ids);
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
