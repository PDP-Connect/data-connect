// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Deletions that a source's sync asked for and that are not carried out yet. The record stays stored and readable; only
 * its key stands here. One row per connection, stream and key:
 *
 *   waiting   asked for; the next sync that ends completely decides
 *   held      too many in 30 days; the owner is asked on the source's page
 *   approved  will be deleted (server/requested-deletions.ts carries it out)
 *   kept      the owner keeps the record; the same request does not ask again
 *
 * The row goes away when the source sends the record again, whatever its state, when the record is deleted, and when its
 * kind of data is cleared. A row
 * whose record is no longer stored means nothing: no count includes it, and the next decision removes it.
 *
 * A source that answers wrongly one day (an empty list, another account) would otherwise delete most of what is stored.
 */

import { createHash } from "node:crypto";
import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../../lib/db.ts";
import { getDb } from "../db.ts";
import { type PersonScope, requirePersonScope, requireSystemScope, type SystemScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";

interface PostgresClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rowCount?: number | null; rows: unknown[] }>;
}
interface SqliteHandle {
  prepare: (sql: string) => { all: (...params: unknown[]) => unknown[]; run: (...params: unknown[]) => unknown };
}

export interface RequestedDeletionKey {
  readonly connectorInstanceId: string;
  readonly recordKey: string;
  readonly stream: string;
}

export interface DeletionRequest extends RequestedDeletionKey {
  readonly emittedAt: string;
  /** The computer whose batch asked. A batch does not name its run: that is the newest one this computer started. */
  readonly device?: { readonly deviceId?: string; readonly sourceInstanceId?: string } | undefined;
  /** The server's own run that asked; null for a run on another computer. */
  readonly runId: string | null;
}

const decidedListeners = new Set<() => void>();
/** Told of each decision and answer, so that approved deletions need not wait for the next periodic look. */
export function onDeletionsDecided(listener: () => void): () => void {
  decidedListeners.add(listener);
  return () => decidedListeners.delete(listener);
}
function tellDecided(): void {
  for (const listener of decidedListeners) {
    listener();
  }
}

/** A request of another computer this old is decided by any complete sync: that computer may never sync again. */
const OTHER_COMPUTER_WAIT_MS = 24 * 60 * 60 * 1000;

/** Up to this many deletions of one kind of data need no question, however few entries there are. */
const ALWAYS_ALLOWED = 5;

/**
 * A sync only asks for a deletion; its end decides. A deletion that names its replacement is a rename and applies at
 * once, like one that comes outside a sync.
 */
export function isDeletionToDecide(
  record: { readonly op?: unknown; readonly replaced_by?: unknown },
  options: { readonly approvedDeletion?: boolean; readonly deviceReservation?: unknown; readonly runId?: string | null }
): boolean {
  return (
    record.op === "delete" &&
    record.replaced_by === undefined &&
    !options.approvedDeletion &&
    Boolean(options.runId || options.deviceReservation)
  );
}

const numbered = (sql: string): string => {
  let index = 0;
  return sql.replace(/\?/gu, () => `$${++index}`);
};

const SELECTED_KEYS = "(d.stream, d.record_key) IN (SELECT * FROM unnest(?::text[], ?::text[]))";
const ROW = "connector_instance_id = ? AND stream = ? AND record_key = ?";
const STORED = `EXISTS (SELECT 1 FROM records r
  WHERE r.connector_instance_id = d.connector_instance_id AND r.stream = d.stream AND r.record_key = d.record_key
    AND r.deleted = FALSE)`;

function askSql(scope: SystemScope): string {
  requireSystemScope(scope);
  return `INSERT INTO connector_requested_deletions AS d
    (connector_instance_id, stream, record_key, state, asked_run_id, asked_run_sequence, emitted_at, asked_at)
  SELECT ?, ?, ?, 'waiting', ?,
         (SELECT MAX(started.run_sequence) FROM collection_run_sequences started
           WHERE started.connector_instance_id = ? AND started.device_id = ? AND started.source_instance_id = ?), ?, ?
   WHERE TRUE
  ON CONFLICT (connector_instance_id, stream, record_key) DO UPDATE
    SET asked_run_id = excluded.asked_run_id, asked_run_sequence = excluded.asked_run_sequence,
        emitted_at = excluded.emitted_at, asked_at = excluded.asked_at
  WHERE d.state = 'waiting'`;
}

const askParams = (request: DeletionRequest, now: string): unknown[] => [
  request.connectorInstanceId,
  request.stream,
  request.recordKey,
  request.runId,
  request.connectorInstanceId,
  request.device?.deviceId ?? null,
  request.device?.sourceInstanceId ?? null,
  request.emittedAt,
  now,
];
const rowParams = (key: RequestedDeletionKey): string[] => [key.connectorInstanceId, key.stream, key.recordKey];

/** Call inside the transaction that would have deleted the record. */
export function askDeletionSqlite(scope: SystemScope, request: DeletionRequest, now: string): void {
  requireSystemScope(scope);
  getDb().prepare(askSql(scope)).run(...askParams(request, now));
}

export async function askDeletionPostgres(
  scope: SystemScope,
  client: PostgresClient,
  request: DeletionRequest,
  now: string
): Promise<void> {
  requireSystemScope(scope);
  // The casts name the types that a SELECT list does not give its parameters.
  const typed = numbered(askSql(scope)).replace("SELECT $1, $2, $3, 'waiting', $4,", "SELECT $1::text, $2::text, $3::text, 'waiting', $4::text,");
  await client.query(typed.replace("$8, $9\n", "$8::text, $9::text\n"), askParams(request, now));
}

/** The source sent the record again, or it is deleted now. Call inside the transaction that saves or deletes it. */
export function forgetDeletionSqlite(scope: SystemScope, key: RequestedDeletionKey): void {
  requireSystemScope(scope);
  getDb()
    .prepare(`DELETE FROM connector_requested_deletions WHERE ${ROW}`)
    .run(...rowParams(key));
}

/** As `forgetDeletionSqlite`, for the records of one group. The rows are locked in one order, as `settle` locks them. */
export async function forgetDeletionsPostgres(
  scope: SystemScope,
  client: PostgresClient,
  connectorInstanceId: string,
  records: readonly { readonly recordKey: string; readonly stream: string }[]
): Promise<void> {
  requireSystemScope(scope);
  await client.query(
    `WITH again AS (
       SELECT d.stream, d.record_key FROM connector_requested_deletions d
         JOIN unnest($2::text[], $3::text[]) AS sent(stream, record_key)
           ON sent.stream = d.stream AND sent.record_key = d.record_key
        WHERE d.connector_instance_id = $1
        ORDER BY d.stream, d.record_key
          FOR UPDATE OF d)
     DELETE FROM connector_requested_deletions gone USING again
      WHERE gone.connector_instance_id = $1 AND gone.stream = again.stream AND gone.record_key = again.record_key`,
    [connectorInstanceId, records.map((record) => record.stream), records.map((record) => record.recordKey)]
  );
}

/** Whether the deletion is still approved. On PostgreSQL the row stays locked until the deletion is saved. */
export function isDeletionApprovedSqlite(scope: SystemScope, key: RequestedDeletionKey): boolean {
  requireSystemScope(scope);
  const sql = `SELECT 1 FROM connector_requested_deletions WHERE ${ROW} AND state = 'approved'`;
  return getDb().prepare(sql).get(...rowParams(key)) !== undefined;
}

export async function isDeletionApprovedPostgres(
  scope: SystemScope,
  client: PostgresClient,
  key: RequestedDeletionKey
): Promise<boolean> {
  requireSystemScope(scope);
  const sql = `SELECT 1 FROM connector_requested_deletions WHERE ${ROW} AND state = 'approved' FOR UPDATE`;
  return (await client.query(numbered(sql), rowParams(key))).rows.length > 0;
}

/** The connection is removed, or one kind of its data is cleared: an old request must not meet a record sent later. */
export function forgetAllDeletionsSqlite(scope: SystemScope, connectorInstanceId: string, stream?: string): void {
  requireSystemScope(scope);
  const sql = "DELETE FROM connector_requested_deletions WHERE connector_instance_id = ?";
  if (stream === undefined) {
    getDb().prepare(sql).run(connectorInstanceId);
  } else {
    getDb().prepare(`${sql} AND stream = ?`).run(connectorInstanceId, stream);
  }
}

/** As `forgetAllDeletionsSqlite`. The rows are locked in one order, as the end of a sync locks them. */
export async function forgetAllDeletionsPostgres(
  scope: SystemScope,
  client: PostgresClient,
  connectorInstanceId: string,
  stream?: string
): Promise<void> {
  requireSystemScope(scope);
  const where = `connector_instance_id = $1${stream === undefined ? "" : " AND stream = $2"}`;
  const params = [connectorInstanceId, ...(stream === undefined ? [] : [stream])];
  await client.query(
    `SELECT 1 FROM connector_requested_deletions WHERE ${where} ORDER BY stream, record_key FOR UPDATE`,
    params
  );
  await client.query(`DELETE FROM connector_requested_deletions WHERE ${where}`, params);
}

/** A sync that ended completely. */
export interface CompletedSync {
  readonly connectorInstanceId: string;
  /** The run read only records that were named, so it says nothing about what other runs asked for. */
  readonly namedRecordsOnly: boolean;
  /** The run was on another computer. */
  readonly onDevice: boolean;
  readonly runId: string;
}

/**
 * The waiting rows that this sync decides about: its own and those of earlier syncs that no longer run. What a sync
 * that still runs has asked for stays waiting, so its end decides, when all of its requests are known. The server is not
 * told when a run on another computer fails, so each computer decides only about what it asked for itself. After a day
 * another one decides too: a computer that was set up again has a new id, and its old one never ends a sync. A computer
 * that does not number its runs asks and decides without a number.
 */
function decidedBy(sync: CompletedSync): { params: unknown[]; sql: string } {
  const base = "d.connector_instance_id = ? AND d.state = 'waiting' AND";
  if (sync.namedRecordsOnly) {
    return { params: [sync.connectorInstanceId, sync.runId], sql: `${base} d.asked_run_id = ?` };
  }
  const own = `(d.asked_run_id IS NOT NULL AND (d.asked_run_id = ? OR NOT EXISTS (
      SELECT 1 FROM run_history h WHERE h.run_id = d.asked_run_id
         AND h.connector_instance_id = d.connector_instance_id AND h.status = 'running')))`;
  if (!sync.onDevice) {
    return { params: [sync.connectorInstanceId, sync.runId], sql: `${base} ${own}` };
  }
  const sameComputer = `d.asked_run_sequence IN (SELECT started.run_sequence FROM collection_run_sequences ended
      JOIN collection_run_sequences started ON started.connector_instance_id = ended.connector_instance_id
       AND started.device_id = ended.device_id AND started.source_instance_id = ended.source_instance_id
       AND started.run_sequence <= ended.run_sequence
     WHERE ended.connector_instance_id = d.connector_instance_id AND ended.run_id = ?)`;
  return {
    params: [sync.connectorInstanceId, sync.runId, sync.runId, new Date(Date.now() - OTHER_COMPUTER_WAIT_MS).toISOString()],
    sql: `${base} (${own} OR (d.asked_run_id IS NULL
      AND (d.asked_run_sequence IS NULL OR ${sameComputer} OR d.asked_at < ?)))`,
  };
}

/** `asked` counts what is decided now and what is already held; what waits for another sync is not part of this one. */
function countsSql(scope: SystemScope, decided: string): string {
  requireSystemScope(scope);
  return `SELECT d.stream AS stream,
    SUM(CASE WHEN d.state = 'held' OR (${decided}) THEN 1 ELSE 0 END) AS asked,
    SUM(CASE WHEN d.state = 'held' THEN 1 ELSE 0 END) AS held,
    SUM(CASE WHEN d.state = 'approved' THEN 1 ELSE 0 END) AS approved
  FROM connector_requested_deletions d
 WHERE d.connector_instance_id = ? AND ${STORED}
 GROUP BY d.stream`;
}
interface StreamCounts {
  readonly approved: number | string;
  readonly asked: number | string;
  readonly held: number | string;
  readonly stream: string;
}

// Read the seed and its corrections in one snapshot, including on the page and when checking an answer.
// The exact count runs only until this connection has a trusted seed. Both queries use d for the kind.
function liveCountSql(postgres: boolean): string {
  const correction = postgres ? " + COALESCE(o.delta, 0)" : "";
  const offsets = postgres
    ? "LEFT JOIN record_live_count_offsets o ON o.connector_instance_id = s.connector_instance_id AND o.stream = d.stream"
    : "";
  return `COALESCE(
    (SELECT COALESCE(c.live_count, 0)${correction} FROM record_live_count_seeds s
       LEFT JOIN record_live_counts c ON c.connector_instance_id = s.connector_instance_id AND c.stream = d.stream
       ${offsets}
      WHERE s.connector_instance_id = d.connector_instance_id AND s.seeded_at IS NOT NULL),
    (SELECT COUNT(*) FROM records r
      WHERE r.connector_instance_id = d.connector_instance_id AND r.stream = d.stream AND r.deleted = FALSE))`;
}

// A missing version counter is recoverable. Without that parent row the high cannot be saved, so hold instead.
function populationSql(scope: SystemScope, postgres: boolean): string {
  requireSystemScope(scope);
  return `SELECT ${liveCountSql(postgres)} AS live, (SELECT MAX(p.peak) FROM connector_deletion_peaks p
    WHERE p.connector_instance_id = d.connector_instance_id AND p.stream = d.stream) AS peak
    FROM version_counter d WHERE d.connector_instance_id = ? AND d.stream = ?`;
}

// The triggers change this row on every live gain or loss. A kind that predates the triggers can have only
// a seed offset. Create the zero delta in that case, preserving a concurrent writer's delta on conflict.
// Read the population in a separate statement so its snapshot includes any writer we waited for.
async function lockLiveCount(scope: SystemScope, client: PostgresClient, id: string, stream: string): Promise<void> {
  requireSystemScope(scope);
  const locked = await client.query(
    "SELECT 1 FROM record_live_counts WHERE connector_instance_id = $1 AND stream = $2 FOR UPDATE",
    [id, stream]
  );
  if (!locked.rows.length) {
    await client.query(
      `INSERT INTO record_live_counts AS c (connector_instance_id, stream, live_count) VALUES ($1, $2, 0)
       ON CONFLICT (connector_instance_id, stream) DO UPDATE SET live_count = c.live_count`,
      [id, stream]
    );
  }
}

// Only a request can lower this kind through a sync. Sample just before that loss, including growth in the
// same sync. A queued approval is already gone for this comparison, even if its worker has yet to run.
function sample(count: StreamCounts, row: unknown) {
  const { live, peak } = row as { live: number | string; peak: number | string | null };
  const current = Number(live) - Number(count.approved);
  const high = Math.max(current, Number(peak));
  const remaining = current - Number(count.asked);
  return { current, hold: high - remaining > ALWAYS_ALLOWED && 2 * remaining < high };
}

function savePeakSql(scope: SystemScope): string {
  requireSystemScope(scope);
  return `INSERT INTO connector_deletion_peaks (connector_instance_id, stream, day, peak) VALUES (?, ?, ?, ?)
    ON CONFLICT (connector_instance_id, stream, day) DO UPDATE SET peak = excluded.peak
    WHERE excluded.peak > connector_deletion_peaks.peak`;
}

function expireSql(scope: SystemScope): string {
  requireSystemScope(scope);
  return "DELETE FROM connector_deletion_peaks WHERE connector_instance_id = ? AND day < ?";
}

function windowDays(now: Date) {
  const first = new Date(now.getTime() - 29 * 86_400_000);
  return { day: now.toISOString().slice(0, 10), first: first.toISOString().slice(0, 10) };
}

export function compareCountStreams(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// PostgreSQL lock order: request rows by stream and key first, even for purges, before any count change
// or cascading peak delete. Decisions, answers and independent removals then take the peak advisory lock.
// Decisions and batch writes take live counts in the same stream order. A decision must never lock the
// connection itself: a save can hold it while waiting for that run to end.
async function lockPeaks(client: PostgresClient, id: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`deletion-peaks:${id}`]);
}

function lowerPeakSql(scope: SystemScope): string {
  requireSystemScope(scope);
  return `UPDATE connector_deletion_peaks SET peak = peak - 1
    WHERE connector_instance_id = ? AND stream = ? AND peak > 0`;
}

/** A live key removed outside the decision. An approval already subtracted it. Erasing an absent key costs zero. */
export function removeOutsideSyncSqlite(scope: SystemScope, key: RequestedDeletionKey): void {
  requireSystemScope(scope);
  if (!isDeletionApprovedSqlite(scope, key)) {
    getDb().prepare(lowerPeakSql(scope)).run(key.connectorInstanceId, key.stream);
  }
  forgetDeletionSqlite(scope, key);
}

export async function removeOutsideSyncPostgres(
  scope: SystemScope,
  client: PostgresClient,
  key: RequestedDeletionKey
): Promise<void> {
  requireSystemScope(scope);
  const deleted = await client.query(
    numbered(`DELETE FROM connector_requested_deletions WHERE ${ROW} RETURNING state`),
    rowParams(key)
  );
  if ((deleted.rows[0] as { state: string } | undefined)?.state !== "approved") {
    await lockPeaks(client, key.connectorInstanceId);
    await client.query(numbered(lowerPeakSql(scope)), [key.connectorInstanceId, key.stream]);
  }
}

function decideSql(scope: SystemScope, where: string): string {
  requireSystemScope(scope);
  return `UPDATE connector_requested_deletions AS d
   SET state = ?, decided_at = ? WHERE ${where}`;
}
function forgetGoneSql(scope: SystemScope): string {
  requireSystemScope(scope);
  return `DELETE FROM connector_requested_deletions AS d
  WHERE d.connector_instance_id = ? AND NOT ${STORED}`;
}

/**
 * Decide about the requests of a sync that ended completely, where its end is recorded: on PostgreSQL in the same
 * transaction. A server that stops before the decision leaves the requests to the next complete sync. More than five
 * and more than half of one kind of data: all of them are held, of every kind, because it is one cause. While the owner
 * has not answered yet, new ones join the question. Otherwise they are approved.
 */
export function settleDeletionsSqlite(scope: SystemScope, sync: CompletedSync, db: SqliteHandle = getDb()): void {
  requireSystemScope(scope);
  const decided = decidedBy(sync);
  const counts = db
    .prepare(countsSql(scope, decided.sql))
    .all(...decided.params, sync.connectorInstanceId) as StreamCounts[];
  const id = sync.connectorInstanceId;
  const { day, first } = windowDays(new Date());
  db.prepare(expireSql(scope)).run(id, first);
  if (counts.length === 0) {
    return;
  }
  let hold = counts.some(({ held }) => Number(held) > 0);
  for (const count of counts) {
    if (Number(count.asked) > Number(count.held)) {
      const { stream } = count;
      const [row] = db.prepare(populationSql(scope, false)).all(id, stream);
      if (!row) {
        hold = true;
        continue;
      }
      const result = sample(count, row);
      db.prepare(savePeakSql(scope)).run(id, stream, day, result.current);
      hold ||= result.hold;
    }
  }
  db.prepare(decideSql(scope, decided.sql)).run(hold ? "held" : "approved", new Date().toISOString(), ...decided.params);
  db.prepare(forgetGoneSql(scope)).run(sync.connectorInstanceId);
  tellDecided();
}

export async function settleDeletionsPostgres(
  scope: SystemScope,
  client: PostgresClient,
  sync: CompletedSync
): Promise<void> {
  requireSystemScope(scope);
  // Lock requests in the same order as a resend. A connection lock would deadlock with a save waiting for its run.
  // Freeze eligibility here. Another run can fail before the UPDATE and make previously excluded keys eligible.
  const decided = decidedBy(sync);
  const sql = `WITH locked AS (
    SELECT d.stream, d.record_key, d.state, (${decided.sql}) AS eligible, ${STORED} AS stored
      FROM connector_requested_deletions d WHERE d.connector_instance_id = ?
      ORDER BY d.stream, d.record_key FOR UPDATE OF d
  )
  SELECT stream, COUNT(*) FILTER (WHERE stored AND (eligible OR state = 'held')) AS asked,
         COUNT(*) FILTER (WHERE stored AND state = 'held') AS held,
         COUNT(*) FILTER (WHERE stored AND state = 'approved') AS approved,
         ARRAY_AGG(record_key) FILTER (WHERE stored AND eligible) AS keys
    FROM locked GROUP BY stream`;
  const counts = (await client.query(numbered(sql), [...decided.params, sync.connectorInstanceId])).rows as
    (StreamCounts & { keys: string[] | null })[];
  const id = sync.connectorInstanceId;
  if (counts.length > 0) {
    await lockPeaks(client, id);
  }
  const { day, first } = windowDays(new Date());
  await client.query(numbered(expireSql(scope)), [id, first]);
  if (counts.length === 0) {
    return;
  }
  let hold = counts.some(({ held }) => Number(held) > 0);
  for (const count of counts.sort((a, b) => compareCountStreams(a.stream, b.stream))) {
    if (Number(count.asked) > Number(count.held)) {
      const { stream } = count;
      await lockLiveCount(scope, client, id, stream);
      const { rows } = await client.query(numbered(populationSql(scope, true)), [id, stream]);
      if (!rows.length) {
        hold = true;
        continue;
      }
      const result = sample(count, rows[0]);
      await client.query(numbered(savePeakSql(scope)), [id, stream, day, result.current]);
      hold ||= result.hold;
    }
  }
  const selected = `d.connector_instance_id = ? AND ${SELECTED_KEYS}`;
  await client.query(numbered(decideSql(scope, selected)), [
    hold ? "held" : "approved",
    new Date().toISOString(),
    sync.connectorInstanceId,
    counts.flatMap(({ stream, keys }) => keys?.map(() => stream) ?? []),
    counts.flatMap(({ keys }) => keys ?? []),
  ]);
  await client.query(numbered(forgetGoneSql(scope)), [sync.connectorInstanceId]);
  tellDecided();
}

export interface ApprovedDeletion extends RequestedDeletionKey {
  readonly connectorId: string;
  readonly emittedAt: string;
}

/** The next approved deletions in key order, after `after`. */
export async function listApprovedDeletions(
  scope: SystemScope,
  after: RequestedDeletionKey | null,
  limit: number
): Promise<ApprovedDeletion[]> {
  requireSystemScope(scope);
  const sql = `SELECT d.connector_instance_id, d.stream, d.record_key, d.emitted_at, ci.connector_id
      FROM connector_requested_deletions d JOIN connector_instances ci ON ci.connector_instance_id = d.connector_instance_id
     WHERE d.state = 'approved'${after ? " AND (d.connector_instance_id, d.stream, d.record_key) > (?, ?, ?)" : ""}
     ORDER BY d.connector_instance_id, d.stream, d.record_key LIMIT ?`;
  const params = [...(after ? rowParams(after) : []), limit];
  // REVIEWED-DYNAMIC: constant statement with a bound limit.
  const rows = (
    isPostgresStorageBackend()
      ? (await postgresQuery(numbered(sql), params)).rows
      : [...iterateDynamicSqlAcknowledged(sql, params)]
  ) as { connector_id: string; connector_instance_id: string; emitted_at: string; record_key: string; stream: string }[];
  return rows.map((row) => ({
    connectorId: row.connector_id,
    connectorInstanceId: row.connector_instance_id,
    emittedAt: row.emitted_at,
    recordKey: row.record_key,
    stream: row.stream,
  }));
}

/** What the source's page says about deletions that are not carried out. */
export interface RequestedDeletionNotice {
  /** A timestamp is for display only. Multiple decisions can share it. */
  readonly decided_at: string | null;
  /** Identifies the complete question, including the held keys. */
  readonly decision_id: string | null;
  readonly held: readonly { readonly count: number; readonly peak: number | null; readonly stored: number; readonly stream: string }[];
  readonly waiting: number;
}

/** Only connections with a held or waiting deletion are in the map. The caller has checked whose they are. */
export async function readRequestedDeletionNotices(
  scope: PersonScope,
  connectorInstanceIds: readonly string[]
): Promise<ReadonlyMap<string, RequestedDeletionNotice>> {
  if (connectorInstanceIds.length === 0) {
    return new Map();
  }
  const { sql, params } = noticeQuery(scope, connectorInstanceIds);
  if (isPostgresStorageBackend()) {
    return noticesFromRows((await postgresQuery(numbered(sql), params)).rows);
  }
  // REVIEWED-DYNAMIC: only the number of placeholders varies.
  return noticesFromRows([...iterateDynamicSqlAcknowledged(sql, params)]);
}

// Use the same ordered snapshot for display and for the check inside the answer transaction. A resend can
// change the keys without changing the count or the time. Only the digest leaves the store.
function noticeQuery(scope: PersonScope, connectorInstanceIds: readonly string[]) {
  const { personId } = requirePersonScope(scope);
  const identity = "d.record_key, r.version, d.asked_run_id, d.asked_run_sequence, d.asked_at, d.decided_at";
  const members = isPostgresStorageBackend()
    ? `json_agg(json_build_array(${identity}) ORDER BY d.record_key)`
    : `json_group_array(json_array(${identity}) ORDER BY d.record_key)`;
  const sql = `SELECT d.connector_instance_id, d.stream, d.state, COUNT(*) AS count, MAX(d.decided_at) AS decided_at,
      CAST(${members} FILTER (WHERE d.state = 'held') AS TEXT) AS members,
      (SELECT MAX(p.peak) FROM connector_deletion_peaks p
        WHERE p.connector_instance_id = d.connector_instance_id AND p.stream = d.stream AND p.day >= ?) AS peak,
      CASE WHEN d.state = 'held' THEN ${liveCountSql(isPostgresStorageBackend())}
        - (SELECT COUNT(*) FROM connector_requested_deletions a JOIN records b
             ON b.connector_instance_id = a.connector_instance_id AND b.stream = a.stream AND b.record_key = a.record_key
           WHERE a.connector_instance_id = d.connector_instance_id AND a.stream = d.stream
             AND a.state = 'approved' AND b.deleted = FALSE) ELSE 0 END AS stored
    FROM connector_requested_deletions d
    JOIN connector_instances ci ON ci.connector_instance_id = d.connector_instance_id
    JOIN records r ON r.connector_instance_id = d.connector_instance_id AND r.stream = d.stream
      AND r.record_key = d.record_key AND r.deleted = FALSE
   WHERE d.connector_instance_id IN (${connectorInstanceIds.map(() => "?").join(", ")})
     AND (ci.owner_subject_id = ? OR ci.owner_subject_id IS NULL)
     AND d.state IN ('held', 'waiting')
   GROUP BY d.connector_instance_id, d.stream, d.state
   ORDER BY d.connector_instance_id, d.stream`;
  return { sql, params: [windowDays(new Date()).first, ...connectorInstanceIds, personId] };
}

function noticesFromRows(rows: unknown[]): Map<string, RequestedDeletionNotice> {
  const notices = new Map<string, RequestedDeletionNotice>();
  for (const row of rows as {
    members: string;
    peak: number | string | null;
    connector_instance_id: string;
    count: number | string;
    decided_at: string | null;
    state: string;
    stored: number | string;
    stream: string;
  }[]) {
    const known = notices.get(row.connector_instance_id) ?? { decided_at: null, decision_id: null, held: [], waiting: 0 };
    const count = Number(row.count);
    notices.set(
      row.connector_instance_id,
      row.state === "waiting"
        ? { ...known, waiting: known.waiting + count }
        : {
            ...known,
            decided_at: [known.decided_at, row.decided_at].reduce((a, b) => ((a ?? "") > (b ?? "") ? a : b)),
            decision_id: createHash("sha256")
              .update(JSON.stringify([known.decision_id, row.connector_instance_id, row.stream, row.stored, row.peak]))
              .update(row.members)
              .digest("hex"),
            held: [
              ...known.held,
              { count, peak: row.peak == null ? null : Number(row.peak), stored: Number(row.stored), stream: row.stream },
            ],
          }
    );
  }
  return notices;
}

/**
 * The owner's answer to the question of one source, for the entries that were shown. "Keep" stays: the same requests do
 * not ask again until the source has sent the record once more. Returns how many entries it covered.
 */
export async function answerHeldDeletions(
  scope: PersonScope,
  answer: { readonly connectorInstanceId: string; readonly remove: boolean; readonly decisionId: string },
  now: string
): Promise<number> {
  const { personId } = requirePersonScope(scope);
  const matchingQuestion = (rows: unknown[]) => {
    const current = noticesFromRows(rows).get(answer.connectorInstanceId);
    return current?.decision_id && current.decision_id === answer.decisionId ? current : null;
  };
  const sql = `UPDATE connector_requested_deletions AS d SET state = ?, decided_at = ?
     WHERE d.connector_instance_id = ? AND d.state = 'held' AND ${STORED}
       AND EXISTS (SELECT 1 FROM connector_instances ci WHERE ci.connector_instance_id = d.connector_instance_id
         AND (ci.owner_subject_id = ? OR ci.owner_subject_id IS NULL))`;
  const reset = `DELETE FROM connector_deletion_peaks WHERE connector_instance_id = ?
    AND stream IN (SELECT d.stream FROM connector_requested_deletions d JOIN connector_instances ci
      ON ci.connector_instance_id = d.connector_instance_id WHERE d.connector_instance_id = ? AND d.state = 'held'
      AND (ci.owner_subject_id = ? OR ci.owner_subject_id IS NULL) AND ${STORED})`;
  const resetParams = [answer.connectorInstanceId, answer.connectorInstanceId, personId];
  const params = [answer.remove ? "approved" : "kept", now, answer.connectorInstanceId, personId];
  if (!isPostgresStorageBackend()) {
    const covered = getDb().transaction(() => {
      const question = noticeQuery(scope, [answer.connectorInstanceId]);
      // REVIEWED-DYNAMIC: one connection, checked under the same write lock as the answer.
      if (!matchingQuestion([...iterateDynamicSqlAcknowledged(question.sql, question.params)])) {
        return 0;
      }
      if (answer.remove) {
        // REVIEWED-DYNAMIC: constant statement.
        execDynamicSqlAcknowledged(reset, resetParams);
      }
      // REVIEWED-DYNAMIC: constant statement.
      return execDynamicSqlAcknowledged(sql, params).changes;
    }).immediate();
    if (covered) {
      tellDecided();
    }
    return covered;
  }
  const covered = await withPostgresTransaction(async (client) => {
    // Use the same lock order as settlement and never extend an answer to rows outside these locks.
    const locked = await client.query<{ stream: string; record_key: string }>(
      `SELECT d.stream, d.record_key FROM connector_requested_deletions d
        WHERE d.connector_instance_id = $1 AND d.state = 'held' AND ${STORED}
          AND EXISTS (SELECT 1 FROM connector_instances ci WHERE ci.connector_instance_id = d.connector_instance_id
            AND (ci.owner_subject_id = $2 OR ci.owner_subject_id IS NULL))
        ORDER BY d.stream, d.record_key FOR UPDATE OF d`,
      [answer.connectorInstanceId, personId]
    );
    await lockPeaks(client, answer.connectorInstanceId);
    const question = noticeQuery(scope, [answer.connectorInstanceId]);
    const rows = (await client.query(numbered(question.sql), question.params)).rows;
    const current = matchingQuestion(rows);
    if (!current || current.held.reduce((sum, group) => sum + group.count, 0) !== locked.rows.length) {
      return 0;
    }
    if (answer.remove) {
      await client.query(numbered(reset), resetParams);
    }
    const updated = await client.query(numbered(`${sql} AND ${SELECTED_KEYS}`), [
      ...params,
      locked.rows.map((row) => row.stream),
      locked.rows.map((row) => row.record_key),
    ]);
    return updated.rowCount ?? 0;
  });
  if (covered) {
    tellDecided();
  }
  return covered;
}
