// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable re-derivation of manifest-derived record columns.
 *
 * A manifest publication can change how `cursor_value`, `primary_key_text`
 * and `semantic_time` derive from `record_json`. Re-deriving them walks every
 * record of the connector, so the publication only queues the work: one
 * `record_derived_repair_pending` row per (connection, stream), in the same
 * transaction as the manifest. A round then works through the queue in
 * bounded pages. A page is one write turn of its connection, and it moves the
 * row's `after_record_key` in the same transaction as the rows it covers, so a
 * crash, timeout or deadline resumes after the last committed page. The turn is
 * given back between pages and the event loop runs a full turn before the next
 * one, so a sync of the same connection waits for one page, never for the
 * stream. The row is deleted when the stream is done. SQLite and PostgreSQL
 * share this loop; only the page differs. The post-install repair runs a round
 * for its connector; the maintenance sweep runs bounded rounds for whatever is
 * left.
 */

import { withConnectorInstanceWrite } from "./connector-instance-write-coordinator.ts";
import { assertConnectorManifestStreamSubsetSync } from "./connector-manifest-write-fence.ts";
import { crashPoint } from "./crash-point.ts";
import { getDb } from "./db.ts";
import { requireSystemScope, type SystemScope } from "./person-scope.ts";
import { postgresRepairRecordDerivedColumnsPage, recordDerivedColumnsStream } from "./postgres-records.ts";
import {
  type BulkChunkBudget,
  isPostgresStorageBackend,
  postgresBulkStatementTimeoutMs,
  postgresQuery,
} from "./postgres-storage.ts";
import { semanticTimeStreamFacts, sqliteRepairSemanticTimesPage } from "./records.ts";

import { queueNextOffsetSortValueRepairs } from "./stores/offset-sort-value-store.ts";
import type { RecordDerivedRepairScope } from "./stores/record-derived-repair-store.ts";

interface PendingRepair extends RecordDerivedRepairScope {
  readonly afterRecordKey: string | null;
  readonly attempts: number;
  readonly jobId: string;
}

export interface RecordDerivedRepairRoundResult {
  readonly attempted: number;
  readonly completed: number;
  readonly failed: number;
  /** Work remained when the round stopped (deadline, contention, or another runner). */
  readonly incomplete: boolean;
}

const MAX_BACKOFF_MS = 60 * 60 * 1000;

function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** Math.min(attempts, 16));
}

type RepairHook = (
  point: "after-page" | "after-snapshot" | "before-page",
  scope: RecordDerivedRepairScope
) => Promise<void> | void;
let repairHookForTest: RepairHook | null = null;

export function __setRecordDerivedRepairHookForTest(hook: RepairHook | null): void {
  repairHookForTest = hook;
}

const SQLITE_REPAIR_PAGE_ROWS = 256;
let sqlitePageRowsForTest: number | null = null;

/** Test seam: rows per SQLite repair page (default 256, the rows a PostgreSQL page reads). */
export function __setSqliteRecordDerivedRepairPageRowsForTest(rows: number | null): void {
  sqlitePageRowsForTest = rows;
}

interface PendingRow {
  after_record_key: string | null;
  attempts: number | string;
  connector_id: string;
  connector_instance_id: string;
  job_id: string;
  stream: string;
}

function toPending(row: PendingRow): PendingRepair {
  return {
    afterRecordKey: row.after_record_key,
    attempts: Number(row.attempts),
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    jobId: row.job_id,
    stream: row.stream,
  };
}

const DEFAULT_LIST_LIMIT = 1000;

// The repair queue is install-wide: a manifest publication queues one row per connection
// of the connector, and a round works through whatever is queued, for every person.
// Each entry takes a SystemScope; the work on one row is keyed by that row's connection.

/** Pending repairs that are not serving a failure backoff, oldest first; on PostgreSQL, changed sort fields first. */
export async function listPendingRecordDerivedRepairs(
  system: SystemScope,
  filter: { readonly connectorId?: string; readonly limit?: number; readonly nowIso?: string } = {}
): Promise<PendingRepair[]> {
  requireSystemScope(system);
  const nowIso = filter.nowIso ?? new Date().toISOString();
  const limit = filter.limit ?? DEFAULT_LIST_LIMIT;
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<PendingRow>(
      `SELECT connector_instance_id, connector_id, stream, job_id, after_record_key, attempts
         FROM record_derived_repair_pending
        WHERE (next_attempt_at IS NULL OR next_attempt_at <= $1)
          AND ($2::text IS NULL OR connector_id = $2)
        -- First the streams whose lists for apps wait for the repair (connectionsWithOneSortField).
        ORDER BY (one_sort_field_job_id IS NOT DISTINCT FROM job_id) ASC, marked_at ASC, connector_instance_id ASC, stream ASC
        LIMIT $3`,
      [nowIso, filter.connectorId ?? null, limit]
    );
    return result.rows.map(toPending);
  }
  const rows = getDb()
    .prepare(
      `SELECT connector_instance_id, connector_id, stream, job_id, after_record_key, attempts
         FROM record_derived_repair_pending
        WHERE (next_attempt_at IS NULL OR next_attempt_at <= ?)
          AND (? IS NULL OR connector_id = ?)
        ORDER BY marked_at ASC, connector_instance_id ASC, stream ASC
        LIMIT ?`
    )
    .all<PendingRow>(nowIso, filter.connectorId ?? null, filter.connectorId ?? null, limit);
  return rows.map(toPending);
}

async function registeredManifest(connectorId: string): Promise<Record<string, unknown> | null> {
  if (isPostgresStorageBackend()) {
    const row = (
      await postgresQuery<{ manifest: unknown }>("SELECT manifest FROM connectors WHERE connector_id = $1", [
        connectorId,
      ])
    ).rows[0];
    if (!row) return null;
    return (typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest) as Record<string, unknown>;
  }
  const row = getDb()
    .prepare("SELECT manifest FROM connectors WHERE connector_id = ?")
    .get<{ manifest: string }>(connectorId);
  return row ? (JSON.parse(row.manifest) as Record<string, unknown>) : null;
}

function manifestStream(manifest: Record<string, unknown>, stream: string): Record<string, unknown> | null {
  const streams = Array.isArray(manifest.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
  return streams.find((candidate) => candidate?.name === stream) ?? null;
}

class RepairRecontendedError extends Error {}

/**
 * Rejects when `signal` aborts, whether or not `work` ever settles. The work keeps running detached; it must
 * check the same signal before each write (see `repairStream`), so it cannot write after the abort.
 */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function reloadPending(system: SystemScope, repair: PendingRepair): Promise<PendingRepair | null> {
  requireSystemScope(system);
  const params = [repair.connectorInstanceId, repair.stream];
  if (isPostgresStorageBackend()) {
    const row = (
      await postgresQuery<PendingRow>(
        `SELECT connector_instance_id, connector_id, stream, job_id, after_record_key, attempts
           FROM record_derived_repair_pending WHERE connector_instance_id = $1 AND stream = $2`,
        params
      )
    ).rows[0];
    return row ? toPending(row) : null;
  }
  const row = getDb()
    .prepare(
      `SELECT connector_instance_id, connector_id, stream, job_id, after_record_key, attempts
         FROM record_derived_repair_pending WHERE connector_instance_id = ? AND stream = ?`
    )
    .get<PendingRow>(...params);
  return row ? toPending(row) : null;
}

async function completeRepair(system: SystemScope, repair: PendingRepair): Promise<boolean> {
  requireSystemScope(system);
  const params = [repair.connectorInstanceId, repair.stream, repair.jobId];
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      "DELETE FROM record_derived_repair_pending WHERE connector_instance_id = $1 AND stream = $2 AND job_id = $3",
      params
    );
    return (result.rowCount ?? 0) > 0;
  }
  return (
    getDb()
      .prepare(
        "DELETE FROM record_derived_repair_pending WHERE connector_instance_id = ? AND stream = ? AND job_id = ?"
      )
      .run(...params).changes > 0
  );
}

async function recordFailure(system: SystemScope, repair: PendingRepair, error: unknown): Promise<void> {
  requireSystemScope(system);
  const message = error instanceof Error ? error.message : String(error);
  const nextAttemptAt = new Date(Date.now() + backoffMs(repair.attempts)).toISOString();
  const params = [repair.connectorInstanceId, repair.stream, repair.jobId, message, nextAttemptAt];
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      `UPDATE record_derived_repair_pending SET attempts = attempts + 1, last_error = $4, next_attempt_at = $5
        WHERE connector_instance_id = $1 AND stream = $2 AND job_id = $3`,
      params
    );
    return;
  }
  getDb()
    .prepare(
      `UPDATE record_derived_repair_pending SET attempts = attempts + 1, last_error = ?, next_attempt_at = ?
        WHERE connector_instance_id = ? AND stream = ? AND job_id = ?`
    )
    .run(message, nextAttemptAt, repair.connectorInstanceId, repair.stream, repair.jobId);
}

type RepairOutcome = "completed" | "incomplete" | "recontended";

interface RepairPage {
  readonly done: boolean;
  readonly lastRecordKey: string | null;
}

interface RepairPageInput {
  readonly afterRecordKey: string | null;
  readonly manifest: Record<string, unknown>;
  readonly repair: PendingRepair;
  readonly signal: AbortSignal | undefined;
  readonly streamDefinition: Record<string, unknown>;
  /** The install-wide scope of the round: each page checks it before it reads or writes. */
  readonly system: SystemScope;
}

/**
 * The statement that moves a stream's checkpoint, in the placeholder style of the engine that runs it (`$1`..`$4`
 * or `?`). Bound as (last key, connection, stream, job), so only the job that holds the row can move it.
 */
function checkpointSql(system: SystemScope, placeholder: (index: number) => string): string {
  requireSystemScope(system);
  return `UPDATE record_derived_repair_pending SET after_record_key = ${placeholder(1)}
    WHERE connector_instance_id = ${placeholder(2)} AND stream = ${placeholder(3)} AND job_id = ${placeholder(4)}`;
}

function checkpointParams(repair: PendingRepair, lastRecordKey: string): [string, string, string, string] {
  return [lastRecordKey, repair.connectorInstanceId, repair.stream, repair.jobId];
}

/**
 * PostgreSQL pages of one stream: chunk transactions that each move the checkpoint with the rows they cover. The
 * chunk budget is shared by the pages of the stream, so a chunk size that had to shrink stays small.
 */
function postgresPages(): (input: RepairPageInput) => Promise<RepairPage> {
  const budget: BulkChunkBudget = { chunkSize: 256 };
  return (input) => {
    const { repair, signal, system } = input;
    requireSystemScope(system);
    return postgresRepairRecordDerivedColumnsPage({
      afterRecordKey: input.afterRecordKey,
      budget,
      connectorId: repair.connectorId,
      connectorInstanceId: repair.connectorInstanceId,
      manifest: { ...input.manifest, streams: [input.streamDefinition] },
      manifestStream: recordDerivedColumnsStream(input.streamDefinition),
      stream: repair.stream,
      withinChunk: async (client, lastRecordKey) => {
        // Checked inside the chunk's transaction, after its derived writes and before the cursor moves: a
        // repair stopped while a statement hung rolls the whole chunk back when it wakes up.
        signal?.throwIfAborted();
        const advanced = await client.query(
          checkpointSql(system, (index) => `$${String(index)}`),
          checkpointParams(repair, lastRecordKey)
        );
        if (!advanced.rowCount) {
          // A newer publication re-queued this stream from the start.
          throw new RepairRecontendedError();
        }
      },
    });
  };
}

/** One SQLite page: one transaction that reads the rows, derives, writes and moves the checkpoint. */
function repairSqlitePage(input: RepairPageInput): Promise<RepairPage> {
  const { repair, signal, system } = input;
  requireSystemScope(system);
  const facts = semanticTimeStreamFacts(input.streamDefinition);
  if (!facts) {
    throw new Error(`stream ${repair.stream} has no name in the registered manifest`);
  }
  // The manifest this repair derives against must still be the one in storage. It is checked in the same
  // synchronous stretch as the page, so no publication can land between the check and the page's commit.
  assertConnectorManifestStreamSubsetSync(repair.connectorId, { ...input.manifest, streams: [input.streamDefinition] });
  return Promise.resolve(
    sqliteRepairSemanticTimesPage(system, {
      afterRecordKey: input.afterRecordKey,
      connectorId: repair.connectorId,
      connectorInstanceId: repair.connectorInstanceId,
      facts,
      pageRows: sqlitePageRowsForTest ?? SQLITE_REPAIR_PAGE_ROWS,
      withinPage: (lastRecordKey) => {
        // Checked inside the page's transaction, after its writes and before the checkpoint moves: a repair
        // stopped while this page waited for its turn rolls the page back whole.
        signal?.throwIfAborted();
        const advanced = getDb()
          .prepare(checkpointSql(system, () => "?"))
          .run(...checkpointParams(repair, lastRecordKey));
        if (advanced.changes === 0) {
          // A newer publication re-queued this stream from the start.
          throw new RepairRecontendedError();
        }
        // The page's writes and the checkpoint are in the open transaction; a process that dies here keeps none.
        crashPoint("record-derived-repair:in-page");
      },
    })
  );
}

/** Give every other callback (timers, sockets, a sync waiting to start) one full turn of the event loop. */
function eventLoopTurn(): Promise<void> {
  return new Promise((settle) => setImmediate(settle));
}

/**
 * Repair one stream of one connection, page by page, on either engine. A page holds the connection's write turn
 * for its own read, derivation and checkpoint, and not a moment longer: between pages the turn is free for any
 * waiting sync, and the loop gives the event loop a full turn before it asks for the turn again.
 */
async function repairStream(
  system: SystemScope,
  repair: PendingRepair,
  timeIsUp: () => boolean,
  signal?: AbortSignal
): Promise<RepairOutcome> {
  requireSystemScope(system);
  const manifest = await registeredManifest(repair.connectorId);
  if (!manifest) {
    throw new Error("registered connector manifest is missing; record column repair retained");
  }
  const streamDefinition = manifestStream(manifest, repair.stream);
  if (!streamDefinition) {
    // The stream left the manifest: there is nothing to derive against.
    return (await completeRepair(system, repair)) ? "completed" : "recontended";
  }
  const repairPage = isPostgresStorageBackend() ? postgresPages() : repairSqlitePage;
  let afterRecordKey = repair.afterRecordKey;
  for (;;) {
    if (timeIsUp()) {
      return "incomplete";
    }
    signal?.throwIfAborted();
    const page = await withConnectorInstanceWrite(
      repair.connectorInstanceId,
      async () => {
        // The signal may have aborted while this repair waited for its turn: the install's bound has passed and
        // the next install has started. A page begun now would take locks and write after that bound.
        signal?.throwIfAborted();
        await repairHookForTest?.("before-page", repair);
        return await repairPage({ afterRecordKey, manifest, repair, signal, streamDefinition, system });
      },
      undefined,
      { purpose: "other" }
    );
    await repairHookForTest?.("after-page", repair);
    if (page.done) {
      return (await completeRepair(system, repair)) ? "completed" : "recontended";
    }
    afterRecordKey = page.lastRecordKey;
    crashPoint("record-derived-repair:after-page");
    await eventLoopTurn();
  }
}

const repairsInFlight = new Set<string>();
/** Repairs the round started and has not seen settle, including any it gave up on at the stop grace. */
const unsettledRepairs = new Set<Promise<void>>();

/**
 * Resolves when every repair a round has started has really settled. A round that is stopped returns after the
 * stop grace even if its write is still blocked; a caller that must not start other work on the same storage until
 * that write is over (the install service's one-repair-at-a-time slot) waits here.
 */
export async function whenRecordDerivedRepairsSettled(): Promise<void> {
  while (unsettledRepairs.size > 0) {
    await Promise.all([...unsettledRepairs]);
  }
}

/** The sweep's round, while it runs, and how many other rounds wait for it to give way. */
let backgroundRound: Promise<unknown> | null = null;
let roundsWaiting = 0;

/**
 * The maintenance sweep's round. It does nothing while another repair is at work, and gives way after the page it is
 * on to a round that an install starts, so two never write at once. `stopped` ends it in the same way.
 */
export async function runBackgroundRecordDerivedRepairRound(
  system: SystemScope,
  options: { readonly maxDurationMs: number; readonly stopped: () => boolean }
): Promise<void> {
  requireSystemScope(system);
  if (backgroundRound || unsettledRepairs.size > 0 || options.stopped()) return;
  const shouldStop = () => roundsWaiting > 0 || options.stopped();
  backgroundRound = repairRound(system, { maxDurationMs: options.maxDurationMs, shouldStop });
  try {
    await backgroundRound;
  } finally {
    backgroundRound = null;
  }
}

/**
 * How long a stopped round waits for the repair it stopped to reach its next signal check: a page already in a
 * database statement ends at the statement timeout (or the lock timeout while it waits for a lock), so wait that
 * long and a little more before giving up on it.
 */
function defaultStopGraceMs(): number {
  return postgresBulkStatementTimeoutMs() + 5000;
}

function noop(): void {
  // Settling is all that matters here.
}

/**
 * Older versions stored a time with a UTC offset as its sort value. Queue each stream that has one, once per database:
 * one connection per transaction until none is left or the time is over. A round then stores the values again, in
 * UTC. SQLite computes the order when it reads and stores no sort value.
 */
export async function queueOffsetSortValueRepairs(
  system: SystemScope,
  options: { readonly maxDurationMs?: number } = {}
): Promise<void> {
  requireSystemScope(system);
  if (!isPostgresStorageBackend()) return;
  const deadline = Date.now() + (options.maxDurationMs ?? Number.POSITIVE_INFINITY);
  while (Date.now() < deadline && (await queueNextOffsetSortValueRepairs(system))) {
    await eventLoopTurn();
  }
}

/**
 * Work through pending column repairs, oldest first, until done or until
 * `maxDurationMs` passes (checked between pages). A failure is recorded on
 * its row with a backoff; the row stays queued.
 */
export async function runRecordDerivedRepairRound(
  system: SystemScope,
  options: Omit<RepairRoundOptions, "shouldStop"> = {}
): Promise<RecordDerivedRepairRoundResult> {
  requireSystemScope(system);
  if (backgroundRound) {
    roundsWaiting += 1;
    // If the signal ends the wait, the round below records that on each repair it did not start.
    await abortable(backgroundRound, options.signal).catch(noop);
    roundsWaiting -= 1;
  }
  return await repairRound(system, options);
}

interface RepairRoundOptions {
  readonly connectorId?: string;
  readonly limit?: number;
  readonly maxDurationMs?: number;
  readonly nowIso?: string;
  /**
   * Stops the round. After it aborts no new repair starts, a page in flight rolls back before it moves the
   * cursor, and a repair that is hung is given up: it is recorded as a failure on its durable row (with the
   * abort reason and a backoff). Its in-flight key is released when the repair it left running settles, so the maintenance sweep retries it and a second repair never starts beside it.
   */
  readonly signal?: AbortSignal;
  /** Asked before each page: true ends the round there, with the rest still queued and no failure recorded. */
  readonly shouldStop?: () => boolean;
  /** After the signal aborts, how long to wait for the repair to stop before giving up on it (default: the bulk statement timeout plus 5 s). */
  readonly stopGraceMs?: number;
}

async function repairRound(system: SystemScope, options: RepairRoundOptions): Promise<RecordDerivedRepairRoundResult> {
  requireSystemScope(system);
  const deadline = Date.now() + (options.maxDurationMs ?? Number.POSITIVE_INFINITY);
  const timeIsUp = () => Date.now() >= deadline || options.shouldStop?.() === true;
  const cap = options.limit ?? DEFAULT_LIST_LIMIT;
  // List one row past the cap: seeing it means the cap cut the list and the
  // round is incomplete even if everything it did list succeeds.
  const listed = await listPendingRecordDerivedRepairs(system, { ...options, limit: cap + 1 });
  const pending = listed.slice(0, cap);
  for (const repair of pending) {
    await repairHookForTest?.("after-snapshot", repair);
  }
  let attempted = 0;
  let completed = 0;
  let failed = 0;
  let incomplete = listed.length > cap;
  // Both engines resume per stream: one repair is one (connection, stream) row.
  for (const repair of pending) {
    const key = `${repair.connectorInstanceId}\u0000${repair.stream}`;
    if (options.signal?.aborted) {
      // Stopped before this repair started: nothing ran, but the stop is recorded so it is visible.
      failed += 1;
      await recordFailure(system, repair, options.signal.reason).catch(() => undefined);
      continue;
    }
    if (timeIsUp() || repairsInFlight.has(key)) {
      incomplete = true;
      continue;
    }
    repairsInFlight.add(key);
    attempted += 1;
    // The repair itself, once started. When the round stops it (the signal aborts) the repair is told to stop
    // and may still be running for a moment; its key is released only when it has settled, not when the round
    // gives up on it, or a second repair would start on the same data beside it.
    let repairing: Promise<unknown> | null = null;
    let repairSettled = false;
    try {
      // The snapshot may be stale by now: another round may have finished
      // the job, and a new publication may have queued a new one. Work only
      // on the job the row holds now, from its current cursor.
      const current = await abortable(reloadPending(system, repair), options.signal);
      if (current?.jobId !== repair.jobId) {
        incomplete = true;
        continue;
      }
      repairing = repairStream(system, current, timeIsUp, options.signal);
      const settledSignal: Promise<void> = repairing.then(noop, noop).then(() => {
        repairSettled = true;
        unsettledRepairs.delete(settledSignal);
      });
      unsettledRepairs.add(settledSignal);
      const outcome = await abortable(repairing, options.signal);
      if (outcome === "completed") completed += 1;
      else incomplete = true;
    } catch (error) {
      if (repairing && options.signal?.aborted) {
        // Give the repair a moment to reach its next signal check, so the caller's next repair starts after it.
        let graceTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          repairing.then(noop, noop),
          new Promise((settle) => {
            graceTimer = setTimeout(settle, options.stopGraceMs ?? defaultStopGraceMs());
          }),
        ]);
        clearTimeout(graceTimer);
      }
      if (error instanceof RepairRecontendedError) {
        incomplete = true;
      } else {
        failed += 1;
        await recordFailure(system, repair, error).catch(() => undefined);
      }
    } finally {
      const release = () => {
        repairsInFlight.delete(key);
      };
      if (repairing && !repairSettled) {
        // Still running after the round gave up on it: hold the key until it settles.
        repairing.then(release, release);
      } else {
        release();
      }
    }
  }
  return { attempted, completed, failed, incomplete };
}
