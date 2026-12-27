// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { type PersonScope, requirePersonScope } from "../server/person-scope.ts";
import { decodeHistoryPageCursor, HistoryInputError, historyDates, historyBackend, historyBounds, historyDaySql, historyLimit, historyPage, historyRows, type HistoryQuery, type HistoryBackend, type HistoryInput, type HistoryList } from "./history-query.ts";
export type SyncOutcome = "finished" | "failed" | "stopped" | "interrupted" | "could_not_start" | "syncing";
/** What a client asks for. */
export interface SyncHistoryQuery extends HistoryInput { only_problems?: boolean; run_id?: string; /** Each day of a list of days also carries its newest single syncs. */ with_syncs?: boolean }
/** `scope` is the person reading: history lists only runs of connections that person owns. */
export interface SyncHistoryInput extends SyncHistoryQuery { scope: PersonScope; /** List single syncs, newest first, over the whole range. Like a single day, it needs a connection. */ each_sync?: boolean }
export interface SyncEvidence { reason: string | null; error: string | null; connector_error: unknown }
export interface SyncMissing { stream: string | null; retryable: boolean }
export interface SyncDay {
  day: string; connection_id: string; connector_id: string;
  ran: number; finished: number; failed: number; stopped: number; interrupted: number;
  could_not_start: number; records: number; last_at: string | null;
  last_outcome: SyncOutcome | null; last_trigger?: string | null; last_run_id?: string | null; manual: number; cause: string | null;
  evidence?: SyncEvidence; missing?: SyncMissing[];
  /** With `with_syncs`: the syncs a request for this one day and connection lists on its first page, and whether it has more. */
  syncs?: SyncEntry[]; more_syncs?: boolean;
}
export interface SyncEntry {
  id: string | null; history_id: string; connection_id: string; connector_id: string;
  at: string; started_at: string; completed_at: string | null; outcome: SyncOutcome;
  records: number; trigger: string | null; cause: string | null;
  /** The person reading is the person whose connection ran: only that person is told "You stopped it". */
  viewer_is_run_owner?: boolean;
  evidence?: SyncEvidence; missing?: SyncMissing[];
}
export type SyncHistory = HistoryList<SyncDay, "days"> | HistoryList<SyncEntry, "syncs">;
function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}
export function syncMissing(value: unknown): SyncMissing[] {
  const gaps = parsed(value);
  if (!Array.isArray(gaps)) return [];
  const missing = new Map<string, SyncMissing>();
  for (const raw of gaps) {
    const gap = parsed(raw);
    if (Array.isArray(gap)) { for (const item of syncMissing(gap)) missing.set(item.stream ?? "", item); continue; }
    if (!gap || typeof gap !== "object") continue;
    const item = gap as Record<string, unknown>;
    if ((item.kind === "run_failed" && item.reason === "connector_protocol_violation") || item.severity === "informational" || item.kind === "informational") continue;
    const stream = typeof item.stream === "string" ? item.stream : null;
    const retryable = (item.recovery_hint as { retryable?: unknown } | undefined)?.retryable === true;
    missing.set(stream ?? "", { stream, retryable });
  }
  return [...missing.values()];
}
const time = "coalesce(completed_at, started_at)";
const ownedConnection = "connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)";
const ran = "status IN ('succeeded','failed','cancelled','abandoned')";
const outcome = `CASE status WHEN 'succeeded' THEN 'finished' WHEN 'cancelled' THEN 'stopped' WHEN 'abandoned' THEN 'interrupted' WHEN 'skipped' THEN 'could_not_start' WHEN 'surface_failed' THEN 'could_not_start' WHEN 'running' THEN 'syncing' ELSE 'failed' END`;
/** One sync as the lists show it. The first value to bind is the person reading. */
const entryColumns = `run_id AS id, CAST(id AS TEXT) AS history_id,
      connector_instance_id AS connection_id, connector_id, ${time} AS at, started_at, completed_at,
      ${outcome} AS outcome, records_emitted AS records, trigger_kind AS trigger,
      coalesce(failure_reason, terminal_reason, error) AS cause,
      coalesce(failure_reason, terminal_reason) AS typed_reason, error AS raw_error, connector_error_json AS connector_error, known_gaps_json AS gaps,
      CASE WHEN (SELECT owner_subject_id FROM connector_instances WHERE connector_instances.connector_instance_id = run_history.connector_instance_id) = ? THEN 1 ELSE 0 END AS owns_run`;
type EntryRow = Omit<SyncEntry, "viewer_is_run_owner"> & { raw_error: string | null; typed_reason: string | null; connector_error: unknown; gaps: unknown; owns_run: number | string };
function syncEntry({ raw_error, typed_reason, connector_error, gaps, owns_run, ...row }: EntryRow): SyncEntry {
  return { ...row, viewer_is_run_owner: Number(owns_run) === 1,
    // The typed slot holds only the structured reason columns. A legacy row with neither keeps its text in `error`.
    evidence: { reason: typed_reason, error: raw_error, connector_error: parsed(connector_error) }, missing: syncMissing(gaps) };
}
export async function readSyncHistory(input: SyncHistoryInput, backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<SyncHistory> {
  const { personId } = requirePersonScope(input.scope);
  historyBounds(input);
  if (input.with_syncs && (input.day || input.run_id || input.each_sync || input.cursor)) throw new HistoryInputError("Only a list of days carries its syncs");
  const cursor = input.cursor ? decodeHistoryPageCursor(input.cursor, /^\d{1,19}$/) : null;
  if (cursor && BigInt(cursor[1]) > BigInt("9223372036854775807")) throw new HistoryInputError("Invalid cursor");
  const page = !input.day && !input.run_id && input.days ? await historyDates(input, backend, query, "FROM run_history", time,
    `${ownedConnection} AND status IN ('succeeded','failed','cancelled','abandoned','skipped','surface_failed')${input.connection_id ? " AND connector_instance_id = ?" : ""}`, [personId, ...(input.connection_id ? [input.connection_id] : [])]) : null;
  if (page?.empty) return {mode:"days",data:[],has_more:false,next_cursor:null,...page.dates};
  const [first, end] = historyBounds(page?.input ?? input);
  const values: unknown[] = [first, end];
  const jsonText = (column: string) => `CAST(${column} AS TEXT)`;
  const gapsAggregate = backend === "postgres" ? "json_agg(known_gaps_json)" : "json_group_array(known_gaps_json)";
  let where = `${time} >= ? AND ${time} < ?`;
  if (input.connection_id) { where += " AND connector_instance_id = ?"; values.push(input.connection_id); }
  if (input.day || input.run_id || input.each_sync) {
    if (input.run_id) { where += " AND run_id = ?"; values.push(input.run_id); }
    if (!input.connection_id && !input.run_id) throw new HistoryInputError(input.day ? "A single day requires a connection" : "A list of syncs requires a connection");
    const limit = historyLimit(input);
    if (cursor) {
      where += ` AND (${time} < ? OR (${time} = ? AND id < ?))`;
      values.push(cursor[0], cursor[0], cursor[1]);
    }
    values.push(personId);
    const rows = await historyRows<EntryRow>(`SELECT ${entryColumns} FROM run_history
      WHERE ${where} AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)
      ORDER BY ${time} DESC, id DESC LIMIT ?`, [personId, ...values, limit + 1], backend, query);
    const entries = rows.map(syncEntry);
    return historyPage(entries, limit, "syncs", (row) => Buffer.from(JSON.stringify([row.at, row.history_id])).toString("base64url"));
  }
  values.push(personId);
  const day = historyDaySql(time, backend, input.offset, input.time_zone);
  const rows = await historyRows<Record<string, unknown>>(`WITH bucketed AS (
    SELECT *, ${day} AS day, ROW_NUMBER() OVER (PARTITION BY ${day}, connector_instance_id
      ORDER BY CASE WHEN ${ran} THEN 0 ELSE 1 END, ${time} DESC, id DESC) AS latest
    FROM run_history WHERE ${where}
      AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)
      AND status IN ('succeeded','failed','cancelled','abandoned','skipped','surface_failed')
  ) SELECT day, connector_instance_id AS connection_id, MAX(connector_id) AS connector_id,
    SUM(CASE WHEN ${ran} THEN 1 ELSE 0 END) AS ran,
    SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS finished,
    SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
    SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS stopped,
    SUM(CASE WHEN status='abandoned' THEN 1 ELSE 0 END) AS interrupted,
    SUM(CASE WHEN status IN ('skipped','surface_failed') THEN 1 ELSE 0 END) AS could_not_start,
    SUM(CASE WHEN ${ran} THEN records_emitted ELSE 0 END) AS records,
    MAX(CASE WHEN latest=1 THEN ${time} END) AS last_at,
    MAX(CASE WHEN latest=1 THEN ${outcome} END) AS last_outcome,
    MAX(CASE WHEN latest=1 THEN trigger_kind END) AS last_trigger,
    MAX(CASE WHEN latest=1 THEN run_id END) AS last_run_id,
    SUM(CASE WHEN ${ran} AND trigger_kind='manual' THEN 1 ELSE 0 END) AS manual,
    MAX(CASE WHEN latest=1 AND status IN ('failed','cancelled','abandoned') THEN coalesce(failure_reason,terminal_reason,error) END) AS cause,
    MAX(CASE WHEN latest=1 AND status IN ('failed','cancelled','abandoned') THEN coalesce(failure_reason,terminal_reason) END) AS typed_reason,
    MAX(CASE WHEN latest=1 THEN error END) AS raw_error,
    MAX(CASE WHEN latest=1 THEN ${jsonText("connector_error_json")} END) AS connector_error,
    ${gapsAggregate} FILTER (WHERE status='succeeded' AND ${jsonText("known_gaps_json")} NOT IN ('[]','{}','null')) AS gaps
    FROM bucketed GROUP BY day, connector_instance_id ORDER BY day DESC, last_at DESC, connection_id`, values, backend, query);
  const data = rows.map((row) => {
    for (const key of ["ran","finished","failed","stopped","interrupted","could_not_start","records","manual"]) row[key] = Number(row[key]);
    const { raw_error, typed_reason, connector_error, gaps, ...fields } = row;
    // The typed slot holds only the structured reason columns; see the per-run query above.
    return { ...fields, evidence: { reason: typed_reason, error: raw_error, connector_error: parsed(connector_error) }, missing: syncMissing(gaps) } as unknown as SyncDay;
  }).filter((row) => !input.only_problems || row.failed + row.stopped + row.interrupted > 0 || Boolean(row.missing?.length));
  if (input.with_syncs) {
    // One statement for the whole range, so a page of many days and connections is not one request for each of them.
    const limit = historyLimit(input);
    const entries = await historyRows<EntryRow & { day: string; newest: number | string }>(`SELECT * FROM (SELECT ${day} AS day, ${entryColumns},
        ROW_NUMBER() OVER (PARTITION BY ${day}, connector_instance_id ORDER BY ${time} DESC, id DESC) AS newest
      FROM run_history WHERE ${where} AND connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?)) AS ranked WHERE newest <= ? ORDER BY newest`, [personId, ...values, limit + 1], backend, query);
    const lists = new Map<string, SyncEntry[]>();
    for (const { day: entryDay, newest: _newest, ...entry } of entries) {
      const key = `${entryDay} ${entry.connection_id}`;
      const list = lists.get(key);
      if (list) list.push(syncEntry(entry)); else lists.set(key, [syncEntry(entry)]);
    }
    for (const row of data) {
      const list = lists.get(`${row.day} ${row.connection_id}`) ?? [];
      row.syncs = list.slice(0, limit);
      row.more_syncs = list.length > limit;
    }
  }
  return { mode: "days", data, has_more: Boolean(page?.dates.before_day), next_cursor: null, ...page?.dates };
}
/** One connection's syncs, newest first, over its whole history: what a day of the page lists, without naming a day. */
export async function readConnectionSyncs(input: { scope: PersonScope; connection_id: string; run_id?: string; limit?: number; cursor?: string },
  backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<HistoryList<SyncEntry, "syncs">> {
  // The range ends tomorrow (UTC), so a sync that started a moment ago is inside it.
  const last = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const page = await readSyncHistory({ ...input, first: "1970-01-01", last, offset: 0, each_sync: true }, backend, query);
  if (page.mode !== "syncs") throw new Error("a list of syncs answered with days");
  return page;
}
