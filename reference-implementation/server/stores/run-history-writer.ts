// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Kind-neutral run-history writer — Authority Slice A.
//
// `run_history` (renamed from `scheduler_run_history`) is generalizing from
// a scheduler-only projection into a run-grain durable projection written
// by every run kind (scheduled, manual, browser, cancelled). This module
// is the writer: it observes the same `run.started` / `run.completed` /
// `run.failed` / `run.cancelled` spine events every run kind already emits
// through `emitSpineEvent` (lib/spine.ts), and creates/finalizes exactly
// one `run_history` row per `run_id`.
//
// See openspec/changes/generalize-run-history-write-authority and
// terminal-read-architecture-fable-0730.md §7 (R7.1) for the design
// rationale. This slice does NOT touch LIST readers or backfill historical
// spine-only runs — see that document for the follow-up slices.
//
// Identity: `run_id` is NOT globally unique. It is minted independently by
// several call sites (runtime/scheduler/run-executor.ts,
// runtime/controller.ts, runtime/index.ts) using Date.now()-based
// generators with no connection-scoped entropy, so two different
// connections can legitimately produce the same run_id (confirmed live —
// see openspec/changes/run-history-backfill-list-cutover). The real
// identity is the pair (run_id, connector_instance_id).
//
// Idempotency: `run_history(run_id, connector_instance_id)` carries a
// unique index (partial, NULLs excluded — `ON CONFLICT` targets must
// repeat that `WHERE run_id IS NOT NULL` clause verbatim to match a
// partial index). `startRunHistory` is `INSERT ... ON CONFLICT(run_id,
// connector_instance_id) WHERE run_id IS NOT NULL DO NOTHING` — a
// retried/duplicate `run.started` is a no-op. `finalizeRunHistory` first
// tries `UPDATE ... WHERE run_id = ? AND connector_instance_id = ? AND
// status = 'running'` (a retried/duplicate terminal event no-ops because
// the row is no longer `running`); if that affects zero rows (the
// started row raced, was lost, or predates this writer), it falls back
// to inserting the run already terminal, which uses the same conflict
// target for the same reason. The `connector_instance_id` fence on every
// UPDATE is load-bearing, not defensive: without it, a terminal or
// progress write for one connection's run could match and corrupt a
// DIFFERENT connection's still-running row sharing the same run_id.
//
// Transaction alignment: SQLite's `emitSpineEvent` insert and this writer's
// insert both go through the same synchronous single-connection handle
// (`better-sqlite3`), so they succeed or fail together whether or not the
// caller wraps both in an explicit `db.transaction()` — there is no partial-
// commit window on that backend. PostgreSQL has no such single-statement
// guarantee, so the postgres path wraps both writes in one
// `withPostgresTransaction` call for run/terminal event types only (every
// other spine event type keeps its original single-statement write, to
// avoid transaction overhead on the hot non-run path).

import { isPersistedRunFailed, isPersistedRunSucceeded } from "@pdpp/display/run-status";
import type { PoolClient } from "pg";
import { exec, execOn, referenceQueries } from "../../lib/db.ts";
import { requireStorageScope, type SystemScope } from "../person-scope.ts";
import { type CompletedSync, settleDeletionsPostgres, settleDeletionsSqlite } from "./requested-deletion-store.ts";
import { displayRecoveryHint, isSignInPageUnexpected, SIGN_IN_PAGE_UNEXPECTED } from "../../lib/sync-cause.ts";

const RUN_STARTED_EVENT_TYPE = "run.started";
// Keep this in lock-step with Spine's canonical terminal set. In particular,
// browser-surface acquisition can fail before connector execution begins, so
// it has no later run.failed event to repair the durable projection.
const RUN_TERMINAL_EVENT_TYPES = new Set([
  "run.completed",
  "run.failed",
  "run.browser_surface_failed",
  "run.cancelled",
  "run.abandoned",
]);
const RUN_PROGRESS_EVENT_TYPE = "run.progress_reported";
const RUN_BATCH_INGESTED_EVENT_TYPE = "run.batch_ingested";

export function isRunHistoryRelevantEventType(eventType: string | null | undefined): boolean {
  return (
    eventType === RUN_STARTED_EVENT_TYPE ||
    RUN_TERMINAL_EVENT_TYPES.has(eventType ?? "") ||
    eventType === RUN_PROGRESS_EVENT_TYPE ||
    eventType === RUN_BATCH_INGESTED_EVENT_TYPE
  );
}

export interface RunHistorySpineEvent {
  /**
   * The event's actor_type. A terminal event's value is stored as the run's
   * provenance (`run_history.actor_type`), e.g. `local_device` for a run a
   * device terminal commit recorded.
   */
  readonly actorType: string;
  readonly connectorId: string | null;
  readonly connectorInstanceId: string | null;
  readonly data: Record<string, unknown>;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly runId: string | null;
  readonly status: string;
}

export interface SqliteRunHistoryDatabase {
  prepare: (sql: string) => { all: (...params: unknown[]) => unknown[]; run: (...params: unknown[]) => unknown };
}

function toTerminalStatus(eventType: string, status: string): string {
  if (eventType === "run.completed") {
    return status || "succeeded";
  }
  if (eventType === "run.cancelled") {
    return "cancelled";
  }
  if (eventType === "run.abandoned") {
    return "abandoned";
  }
  if (eventType === "run.browser_surface_failed") {
    // The browser lease's terminal vocabulary (`surface_failed`) is already
    // the established run-summary status for this pre-launch path. Preserve
    // it so live writes match historical backfill's existing Spine fold.
    return status || "surface_failed";
  }
  return "failed";
}

// Bounded facts payload (R7.1): the SpineSummary-relevant fields present on
// the terminal event's own `data` that this writer does not promote to
// indexed scalars. This is NOT the full SpineSummary — `summarizeEvents`
// (lib/spine.ts) folds across every event in a run's window (e.g.
// browser-surface fields usually arrive on an earlier
// `run.browser_surface_released` sub-event, not the terminal event
// itself); reproducing that full fold is explicitly out of scope for
// Slice A's writer. Kept small and terminal-event-only on purpose.
//
// `known_gaps`, `collection_facts`, `recovery_only` (added for the
// run-history LIST cutover, terminal-read-architecture-fable-0730.md §9)
// let `toConnectorRunSummary`-equivalent readers build a full
// `ConnectorRunSummary` from this row alone — no per-run
// `readRunTerminalEventData` spine read on GET (G1).
const FACTS_JSON_KEYS = [
  "collection_facts",
  // The per-connection collection revision a local terminal run committed at
  // (server/stores/collection-revision-store.ts). The coverage projection
  // binds the run's proof to it.
  "collection_revision",
  // The run's place in run order: the sequence issued at its start and the
  // storage epoch it was recorded in. A proof is eligible only while it is
  // the connection's run-order marker in the current epoch.
  "run_sequence",
  "storage_epoch",
  "needs_input",
  // Preserve presence separately from the schema's records_emitted DEFAULT 0.
  // A missing runtime field is not evidence of zero yield.
  "records_emitted",
  "reported_records_emitted",
  "records_attempted",
  "records_accepted",
  // Changed copies kept unsaved; the summary reads it as records_not_updated.
  "records_conflicted",
  // Records older than the owner's start date, sent by the connector and not saved.
  "records_before_start_date",
  "records_permanently_rejected",
  "records_unresolved_retryable",
  "records_flushed",
  // What started the run (manual, scheduled, retry, webhook), so a reader can
  // tell a sync the person pressed from one the schedule ran.
  "trigger_kind",
  "browser_surface_lease_id",
  "browser_surface_profile_key",
  "browser_surface_status",
  "browser_surface_wait_reason",
  "known_gaps",
  // What a succeeded run left of a long history (lib/history-import.ts).
  "history_continuation",
  "asked_person",
  "ordinary_schedule_read",
  // The run's newest request to a person got no answer (lib/source-hold.ts).
  "asked_unanswered",
  // Whether the run saved its place: a failed run that saved some streams did reach the source (lib/source-hold.ts).
  "checkpoint_commit_status",
  "recovery_only",
  // The kinds of left-over detail such a run touched (runtime/recovery-due.ts).
  "recovery_streams",
  "collection_rate",
] as const;

function factsJsonFromTerminalData(data: Record<string, unknown>): string {
  const facts: Record<string, unknown> = {};
  // Browser-surface lifecycle events carry their projection as a bounded
  // nested object. Persist the same whitelisted fields as flattened terminal
  // data so product readers remain run_history-only.
  const browserSurface =
    typeof data.browser_surface === "object" && data.browser_surface !== null && !Array.isArray(data.browser_surface)
      ? (data.browser_surface as Record<string, unknown>)
      : null;
  for (const key of FACTS_JSON_KEYS) {
    if (key === "records_emitted" && terminalRecordsEmitted(data) === null) continue;
    if (data[key] !== undefined) {
      facts[key] = data[key];
    } else if (key.startsWith("browser_surface_") && browserSurface?.[key] !== undefined) {
      facts[key] = browserSurface[key];
    }
  }
  return JSON.stringify(facts);
}

function runtimeFailureConnectorErrorJson(data: Record<string, unknown>): string | null {
  const { failure_message, failure_origin, runtime_failure } = data as {
    failure_message?: unknown;
    failure_origin?: unknown;
    runtime_failure?: unknown;
  };
  if (typeof failure_message !== "string" || !failure_message) {
    return null;
  }
  const runtimeFailure =
    runtime_failure && typeof runtime_failure === "object" && !Array.isArray(runtime_failure)
      ? (runtime_failure as Record<string, unknown>)
      : null;
  const runtimeFailureCode = typeof runtimeFailure?.code === "string" ? runtimeFailure.code : null;
  const runtimeFailureRetryable = typeof runtimeFailure?.retryable === "boolean" ? runtimeFailure.retryable : null;
  const runtimeFailureCauseChain = Array.isArray(runtimeFailure?.cause_chain) ? runtimeFailure.cause_chain : null;
  return JSON.stringify({
    code: runtimeFailureCode,
    message: failure_message,
    origin: typeof failure_origin === "string" && failure_origin ? failure_origin : "runtime",
    retryable: runtimeFailureRetryable,
    ...(runtimeFailureCauseChain?.length ? { cause_chain: runtimeFailureCauseChain } : {}),
  });
}

function failureReasonFromTerminalData(data: Record<string, unknown>, failed: boolean): string | null {
  if (failed && (isSignInPageUnexpected(data.connector_error_code, data.connector_error_message) ||
      isSignInPageUnexpected(data.connector_error_code, data.failure_message))) {
    return SIGN_IN_PAGE_UNEXPECTED;
  }
  return typeof data.failure_message === "string" && data.failure_message ? data.failure_message : null;
}

function connectorErrorJsonFromTerminalData(
  data: Record<string, unknown>,
  { runtimeFallback }: { runtimeFallback: boolean }
): string | null {
  // The executor flattens connector-error fields onto the terminal event's
  // data (buildTerminalConnectorFields, runtime/index.ts) rather than
  // nesting a `connectorError` object — reassemble the subset this writer
  // cares about.
  const { connector_error_code, connector_error_message, connector_error_retryable } = data as {
    connector_error_code?: unknown;
    connector_error_message?: unknown;
    connector_error_retryable?: unknown;
  };
  if (
    connector_error_message === undefined &&
    connector_error_code === undefined &&
    connector_error_retryable === undefined
  ) {
    // A run the RUNTIME failed (not the connector) carries no
    // `connector_error_*` field: the connector reported DONE without an error
    // and the runtime rejected the run afterwards. Without this fallback the
    // owner sees a terminal failure with an empty explanation while the real
    // reason exists only in the container log. `failure_message` is the
    // runtime-authored explanation already persisted on the terminal spine
    // event (buildTerminalErrorFields, runtime/index.ts); carry it through so
    // the stored error is never blank. `failure_origin` distinguishes it from
    // a connector-authored message.
    return runtimeFallback ? runtimeFailureConnectorErrorJson(data) : null;
  }
  const displayHint = displayRecoveryHint(data.connector_error_recovery_hint);
  return JSON.stringify({
    code: connector_error_code ?? null,
    message: connector_error_message ?? null,
    retryable: connector_error_retryable ?? null,
    ...(displayHint ? { recovery_hint: displayHint } : {}),
  });
}

/**
 * Best-effort record of the run.started `data` payload for the eventual
 * `insert-finalized-run-history` fallback (a terminal event arriving with
 * no prior started row). Kept intentionally minimal — the source_json
 * column mirrors the shape scheduler's own writer already stores.
 */
function sourceJsonForStart(data: Record<string, unknown>): string {
  return JSON.stringify({
    automation_mode: data.automation_mode ?? null,
    collection_mode: data.collection_mode ?? null,
    grant_id: data.grant_id ?? null,
    persist_state: data.persist_state ?? null,
    scope: data.scope ?? null,
  });
}

// The run.progress_reported handler emits collection_rate only when the
// connector reports one (runtime/index.ts's handleProgressMessage), and the
// runtime emits ingest_wait only when a wait for DataConnect to finish saving
// starts (`{ since }`) or ends (`null`, which removes the key); most progress
// events carry neither and must not overwrite facts_json with an empty merge.
function progressFactsMerge(data: Record<string, unknown>): Record<string, unknown> | null {
  const merge: Record<string, unknown> = {};
  if (data.collection_rate !== undefined) {
    merge.collection_rate = data.collection_rate;
  }
  if (data.ingest_wait !== undefined) {
    merge.ingest_wait = data.ingest_wait;
  }
  return Object.keys(merge).length > 0 ? merge : null;
}

function collectionRateMergeJson(data: Record<string, unknown>): string | null {
  const merge = progressFactsMerge(data);
  return merge === null ? null : JSON.stringify(merge);
}

function batchFactsMergeJson(data: Record<string, unknown>): string | null {
  return typeof data.records_emitted === "number" && Number.isFinite(data.records_emitted)
    ? JSON.stringify({ records_emitted: data.records_emitted })
    : null;
}

// A terminal event with no usable count says nothing about yield: null here
// means "keep the count the committed batches already recorded", never zero.
// A NaN or Infinity count is not a count, with the same finiteness guard the
// batch merge uses. The count is only absent-as-zero when no row exists yet
// (the insert fallback below).
function terminalRecordsEmitted(data: Record<string, unknown>): number | null {
  return typeof data.records_emitted === "number" && Number.isFinite(data.records_emitted) ? data.records_emitted : null;
}

function requireSystemScope(system: SystemScope): void {
  if (requireStorageScope(system).kind !== "system") {
    throw new TypeError("run history is written under an install-wide scope");
  }
}

type SqliteRunHistoryExecute = (
  query: Parameters<typeof exec>[0],
  params: Parameters<typeof exec>[1]
) => ReturnType<typeof exec>;

// The writer projects a spine event the server itself made into that run's
// run_history row, keyed by the event's run and connection, and returns no rows.
// It is install-wide work, so each entry takes a SystemScope.
export function writeSqliteRunHistoryForSpineEvent(system: SystemScope, event: RunHistorySpineEvent): void {
  requireSystemScope(system);
  writeSqliteRunHistoryWith(event, exec, (sync) => settleDeletionsSqlite(system, sync));
}

export function writeSqliteRunHistoryForSpineEventOn(
  system: SystemScope,
  event: RunHistorySpineEvent,
  dbHandle: SqliteRunHistoryDatabase
): void {
  requireSystemScope(system);
  writeSqliteRunHistoryWith(
    event,
    (query, params) => execOn(dbHandle, query, params),
    (sync) => settleDeletionsSqlite(system, sync, dbHandle)
  );
}

/**
 * The sync whose requests to delete are decided now: one that ended completely. A run that failed or was stopped leaves
 * its requests waiting, and one that only fetched left-over details has not seen what the source still lists.
 */
function completedSync(event: RunHistorySpineEvent, terminalStatus: string): CompletedSync | null {
  const { connectorInstanceId, runId } = event;
  if (!(connectorInstanceId && runId && isPersistedRunSucceeded(terminalStatus)) || event.data.recovery_only === true) {
    return null;
  }
  return {
    connectorInstanceId,
    namedRecordsOnly: event.data.named_records_only === true,
    onDevice: event.actorType === "local_device",
    runId,
  };
}

function writeSqliteRunHistoryWith(
  event: RunHistorySpineEvent,
  execute: SqliteRunHistoryExecute,
  settle: (sync: CompletedSync) => void
): void {
  if (!(event.runId && event.connectorInstanceId && event.connectorId)) {
    // A run event with no connector_instance_id is rejected upstream in
    // emitSpineEvent (assertRunEventHasConnectorInstanceId) for
    // run.started; a terminal event missing identity here means the
    // caller did not thread run connection identity through — skip
    // rather than write a row with fabricated identity.
    return;
  }

  if (event.eventType === RUN_PROGRESS_EVENT_TYPE) {
    // Merge-only, fenced by status='running' (see the query's own
    // comment): a terminal write that already landed makes this a
    // no-op, never overwriting finalized facts_json with a stale
    // in-flight progress snapshot.
    const mergeJson = collectionRateMergeJson(event.data);
    if (mergeJson !== null) {
      execute(referenceQueries.controllerMergeRunHistoryCollectionRate, [
        mergeJson,
        event.runId,
        event.connectorInstanceId,
      ]);
    }
    return;
  }

  if (event.eventType === RUN_BATCH_INGESTED_EVENT_TYPE) {
    const mergeJson = batchFactsMergeJson(event.data);
    if (mergeJson !== null) {
      execute(referenceQueries.controllerMergeRunHistoryBatchFacts, [
        mergeJson,
        mergeJson,
        event.runId,
        event.connectorInstanceId,
      ]);
    }
    return;
  }

  if (event.eventType === RUN_STARTED_EVENT_TYPE) {
    execute(referenceQueries.controllerStartRunHistory, [
      event.runId,
      event.connectorInstanceId,
      event.connectorId,
      typeof event.data.trigger_kind === "string" ? event.data.trigger_kind : null,
      sourceJsonForStart(event.data),
      event.occurredAt,
    ]);
    return;
  }

  const terminalStatus = toTerminalStatus(event.eventType, event.status);
  // failure_message / failure_origin are failure semantics: a succeeded run
  // never stores a runtime-authored failure reason or fallback error, even if
  // the payload carries one. Explicit connector_error_* fields stay authoritative.
  const isSucceeded = isPersistedRunSucceeded(terminalStatus);
  const connectorErrorJson = connectorErrorJsonFromTerminalData(event.data, { runtimeFallback: !isSucceeded });
  // `terminal_reason` is the executor's `data.reason` (e.g.
  // "connector_reported_failed", "owner_cancelled"). `failure_reason` is the
  // runtime-authored terminal explanation, `data.failure_message`, the same
  // value the scheduler stores for its own runs (runtime/scheduler/run-executor.ts).
  const terminalReason = typeof event.data.reason === "string" ? event.data.reason : null;
  const failureReason = isSucceeded
    ? null
    : failureReasonFromTerminalData(event.data, isPersistedRunFailed(terminalStatus));
  const factsJson = factsJsonFromTerminalData(event.data);
  const recordsEmitted = terminalRecordsEmitted(event.data);

  const finalizeResult = execute(referenceQueries.controllerFinalizeRunHistory, [
    terminalStatus,
    event.occurredAt,
    recordsEmitted,
    connectorErrorJson,
    failureReason,
    terminalReason,
    recordsEmitted,
    factsJson,
    factsJson,
    event.actorType,
    event.actorType,
    event.runId,
    event.connectorInstanceId,
  ]);
  const completed = completedSync(event, terminalStatus);
  if (finalizeResult.changes > 0) {
    if (completed) {
      settle(completed);
    }
    return;
  }

  const insertResult = execute(referenceQueries.controllerInsertFinalizedRunHistory, [
    event.runId,
    event.connectorInstanceId,
    event.connectorId,
    typeof event.data.trigger_kind === "string" ? event.data.trigger_kind : null,
    sourceJsonForStart(event.data),
    terminalStatus,
    event.occurredAt,
    event.occurredAt,
    recordsEmitted ?? 0,
    connectorErrorJson,
    failureReason,
    terminalReason,
    factsJson,
    event.actorType,
  ]);
  if (completed && insertResult.changes > 0) {
    settle(completed);
  }
}

export async function writePostgresRunHistoryForSpineEvent(
  system: SystemScope,
  client: PoolClient,
  event: RunHistorySpineEvent
): Promise<void> {
  requireSystemScope(system);
  if (!(event.runId && event.connectorInstanceId && event.connectorId)) {
    return;
  }

  if (event.eventType === RUN_PROGRESS_EVENT_TYPE) {
    // Merge-only, fenced by status='running': a terminal write that
    // already landed makes this a no-op, never overwriting finalized
    // facts_json with a stale in-flight progress snapshot. jsonb `||`
    // is a single atomic statement — no read-then-write race window.
    const merge = progressFactsMerge(event.data);
    if (merge !== null) {
      // SQLite's json_patch removes a key set to null; jsonb `||` would store the null. A wait that ended is
      // removed the same way here, so both backends hold the same facts: the key is there only while waiting.
      const { ingest_wait: wait, ...rest } = merge;
      const payload = wait === undefined || wait === null ? rest : { ...rest, ingest_wait: wait };
      await client.query(
        `UPDATE run_history
         SET facts_json = (COALESCE(facts_json, '{}'::jsonb) - $4::text) || $1::jsonb
         WHERE run_id = $2
           AND connector_instance_id = $3
           AND status = 'running'`,
        [JSON.stringify(payload), event.runId, event.connectorInstanceId, wait === undefined ? "" : "ingest_wait"]
      );
    }
    return;
  }

  if (event.eventType === RUN_BATCH_INGESTED_EVENT_TYPE) {
    const recordsEmitted = event.data.records_emitted;
    if (typeof recordsEmitted === "number" && Number.isFinite(recordsEmitted)) {
      await client.query(
        `UPDATE run_history
         SET records_emitted = GREATEST(records_emitted, $1),
             facts_json = COALESCE(facts_json, '{}'::jsonb) || jsonb_build_object('records_emitted', $1)
         WHERE run_id = $2
           AND connector_instance_id = $3
           AND status = 'running'`,
        [recordsEmitted, event.runId, event.connectorInstanceId]
      );
    }
    return;
  }

  if (event.eventType === RUN_STARTED_EVENT_TYPE) {
    await client.query(
      `INSERT INTO run_history(
         run_id, connector_instance_id, connector_id, trigger_kind, source_json,
         status, known_gaps_json, started_at, attempt, scheduler_managed
       ) VALUES($1, $2, $3, $4, $5::jsonb, 'running', '[]'::jsonb, $6, 1, false)
       ON CONFLICT(run_id, connector_instance_id) WHERE run_id IS NOT NULL DO NOTHING`,
      [
        event.runId,
        event.connectorInstanceId,
        event.connectorId,
        typeof event.data.trigger_kind === "string" ? event.data.trigger_kind : null,
        sourceJsonForStart(event.data),
        event.occurredAt,
      ]
    );
    return;
  }

  const terminalStatus = toTerminalStatus(event.eventType, event.status);
  // failure_message / failure_origin are failure semantics: a succeeded run
  // never stores a runtime-authored failure reason or fallback error, even if
  // the payload carries one. Explicit connector_error_* fields stay authoritative.
  const isSucceeded = isPersistedRunSucceeded(terminalStatus);
  const connectorErrorJson = connectorErrorJsonFromTerminalData(event.data, { runtimeFallback: !isSucceeded });
  // `terminal_reason` is the executor's `data.reason` (e.g.
  // "connector_reported_failed", "owner_cancelled"). `failure_reason` is the
  // runtime-authored terminal explanation, `data.failure_message`, the same
  // value the scheduler stores for its own runs (runtime/scheduler/run-executor.ts).
  const terminalReason = typeof event.data.reason === "string" ? event.data.reason : null;
  const failureReason = isSucceeded
    ? null
    : failureReasonFromTerminalData(event.data, isPersistedRunFailed(terminalStatus));
  const factsJson = factsJsonFromTerminalData(event.data);
  const recordsEmitted = terminalRecordsEmitted(event.data);

  const finalizeResult = await client.query(
    `UPDATE run_history
     SET status = $1,
         completed_at = $2,
         records_emitted = COALESCE($3::integer, records_emitted),
         connector_error_json = $4::jsonb,
         failure_reason = $5,
         terminal_reason = $6,
         facts_json = CASE
           WHEN $3::integer IS NULL AND jsonb_typeof(facts_json->'records_emitted') = 'number'
             THEN $7::jsonb || jsonb_build_object('records_emitted', records_emitted)
           ELSE $7::jsonb
         END,
         actor_type = $8,
         scheduler_managed = CASE WHEN $8 = 'local_device' THEN false ELSE scheduler_managed END
     WHERE run_id = $9
       AND connector_instance_id = $10
       AND status = 'running'`,
    [
      terminalStatus,
      event.occurredAt,
      recordsEmitted,
      connectorErrorJson,
      failureReason,
      terminalReason,
      factsJson,
      event.actorType,
      event.runId,
      event.connectorInstanceId,
    ]
  );
  const completed = completedSync(event, terminalStatus);
  if ((finalizeResult.rowCount ?? 0) > 0) {
    if (completed) {
      await settleDeletionsPostgres(system, client, completed);
    }
    return;
  }

  const insertResult = await client.query(
    `INSERT INTO run_history(
       run_id, connector_instance_id, connector_id, trigger_kind, source_json,
       status, known_gaps_json, started_at, completed_at, records_emitted,
       connector_error_json, failure_reason, terminal_reason, facts_json, actor_type, attempt, scheduler_managed
     ) VALUES($1, $2, $3, $4, $5::jsonb, $6, '[]'::jsonb, $7, $8, $9, $10::jsonb, $11, $12, $13::jsonb, $14, 1, false)
     ON CONFLICT(run_id, connector_instance_id) WHERE run_id IS NOT NULL DO NOTHING`,
    [
      event.runId,
      event.connectorInstanceId,
      event.connectorId,
      typeof event.data.trigger_kind === "string" ? event.data.trigger_kind : null,
      sourceJsonForStart(event.data),
      terminalStatus,
      event.occurredAt,
      event.occurredAt,
      recordsEmitted ?? 0,
      connectorErrorJson,
      failureReason,
      terminalReason,
      factsJson,
      event.actorType,
    ]
  );
  if (completed && (insertResult.rowCount ?? 0) > 0) {
    await settleDeletionsPostgres(system, client, completed);
  }
}
