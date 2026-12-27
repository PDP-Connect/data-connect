// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { INTERNAL_OWNER_CLIENT_IDS } from "../server/reference-local-defaults.ts";
import { CLIENT_DOMAIN_VERIFICATIONS_SQL, hasDomainControlEvidence, jsonObject, returnHostFrom, type AppAccess } from "./app-access.ts";
import { isPostgresReadIndexValid, postgresQueryWithoutJit, SERVED_COMBINATION_INDEX_NAME, SERVED_COMBINATION_KEY_COLUMNS } from "../server/postgres-storage.ts";
import { decodeHistoryPageCursor, HistoryInputError, historyBackend, historyBounds, historyDaySql, historyLimit, historyPage, historyRows, type HistoryQuery, type HistoryBackend, type HistoryInput, type HistoryList } from "./history-query.ts";
export interface AppHistoryInput extends HistoryInput { client_ids?: string[] }
export interface AppReadSource { last_at?: string | null; source_id: string; source_kind: string | null; connection_id: string | null; reads: number; records: number | null }
export interface AppReadDay {
  day: string; client_id: string; reads: number; across_sources: number; sources: AppReadSource[];
  last_at: string | null; last_refusal_at?: string | null; permission_refusals: number;
}
export interface AccessChange {
  id: string; trace_id: string; day: string; at: string; client_id: string;
  change: "allowed" | "not_allowed" | "removed"; source_id: string | null;
  source_kind: string | null; connection_id: string | null;
  sources?: { source_id: string; source_kind: string | null; connection_id: string | null }[];
}
export interface AppReadEntry {
  id: string; trace_id: string; at: string; client_id: string; shape: string | null;
  source_id: string | null; source_kind: string | null; connection_id: string | null;
  record_kind: string | null; records: number | null; metric: string | null;
  occurrences?: number;
  refused: boolean; reason: string | null;
}
/**
 * One approval's newest call that asked what the app can read (the schema, stream list, connector list or stream
 * metadata). It reads no records. One per approval, whatever the number of calls; `day` is the day of that newest call.
 */
export interface AppLook { id: string; client_id: string; grant_id: string | null; day: string; at: string }
export type AppHistory = (HistoryList<AppReadDay, "days"> & { changes: AccessChange[]; identities: AppAccess[]; looks: AppLook[] }) | (HistoryList<AppReadEntry, "reads"> & { discovery?: AppReadEntry[] });
export interface AppLastRead {
  client_id: string; last_at: string | null;
  /**
   * The newest call (across this person's own approvals of the app) that asked what the app can read: the schema,
   * stream list, connector list or stream metadata. Such a call reads no records, so it never moves `last_at`.
   * Null: the app made none.
   */
  looked_at: string | null;
  sources: { source_id: string; source_kind: string | null; connection_id: string | null; last_at: string | null }[];
}
/** Discovery describes available data rather than disclosing its contents. */
export const DISCOVERY_SHAPES = ["schema", "stream_list", "connector_list", "stream_metadata"] as const;
export const PERMISSION_REFUSALS = ["grant_invalid", "grant_revoked", "grant_expired", "fresh_consent_required", "field_not_granted", "grant_stream_not_allowed"] as const;
const accessTypes = "'consent.approved','consent.denied','grant.issued','grant.revoked','grant_package.issued','grant_package.revoked','client.deleted'";
const historyTypes = `'disclosure.served','query.rejected',${accessTypes}`;
function field(key: string, backend: HistoryBackend): string {
  return backend === "postgres" ? `e.data_json->>'${key}'` : `json_extract(e.data_json, '$.${key}')`;
}
function appReadCountSql(backend: HistoryBackend): string {
  const rawCount = `CAST(${field("record_count", backend)} AS TEXT)`;
  const countGuard = backend === "postgres" ? `${rawCount} ~ '^[0-9]{1,15}$'` : `length(${rawCount}) BETWEEN 1 AND 15 AND ${rawCount} NOT GLOB '*[^0-9]*'`;
  return `CASE WHEN ${countGuard} THEN CAST(${rawCount} AS BIGINT) END`;
}
/**
 * `column NOT IN (<the person's own clients>)`, for a query that binds INTERNAL_OWNER_CLIENT_IDS. With `from`
 * the binds are numbered ($4, $5 for 4), else they are `?`. The one place that turns the list into SQL.
 */
function notInternalOwnerClient(column: string, from?: number): string {
  const binds = INTERNAL_OWNER_CLIENT_IDS.map((_, index) => (from === undefined ? "?" : `$${from + index}`));
  return `${column} NOT IN (${binds.join(", ")})`;
}
export function appHistorySql(input: AppHistoryInput, backend: HistoryBackend, subjectId: string) {
  const [first, end] = historyBounds(input);
  const client = "coalesce(e.client_id, g.client_id)";
  const source = `coalesce(e.connector_instance_id, ${field("requested_connection_id", backend)}, e.source_id)`;
  const connection = `coalesce(e.connector_instance_id, ${field("requested_connection_id", backend)})`;
  const sourceKind = `CASE WHEN ${connection} IS NOT NULL THEN 'connector' ELSE e.source_kind END`;
  const shape = field("query_shape", backend);
  const reason = backend === "postgres" ? "e.data_json->'error'->>'code'" : "json_extract(e.data_json, '$.error.code')";
  const records = appReadCountSql(backend);
  // The person's own reads (the console, and the owner key) are not an app's: Activity never lists them.
  const values: unknown[] = [first, end, subjectId, subjectId, ...INTERNAL_OWNER_CLIENT_IDS];
  let where = `e.occurred_at >= ? AND e.occurred_at < ? AND
    (e.subject_id = ? OR g.subject_id = ?) AND ${client} IS NOT NULL AND ${notInternalOwnerClient(client)}`;
  if (input.client_ids?.length) {
    where += ` AND ${client} IN (${input.client_ids.map(() => "?").join(",")})`; values.push(...input.client_ids);
  }
  if (input.connection_id) { where += ` AND (${source} = ? OR ${connection} = ?)`; values.push(input.connection_id, input.connection_id); }
  const from = "FROM spine_events e LEFT JOIN grants g ON g.grant_id=e.grant_id";
  return { client, source, sourceKind, connection, shape, reason, records, values, where, from };
}
export async function readAppHistory(subjectId: string, input: AppHistoryInput, backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<AppHistory> {
  const cursor = input.cursor ? decodeHistoryPageCursor(input.cursor, /^\S+$/) : null;
  const { client, source, sourceKind, connection, shape, reason, records, values, where: range, from } = appHistorySql(input, backend, subjectId);
  // Every statement below asks for some of these types. Naming them all as well leaves out nothing, and SQLite uses the
  // index of this page's events (SQLITE_APP_HISTORY_INDEX) only for a statement that repeats the index's own list.
  const where = backend === "sqlite" ? `${range} AND e.event_type IN (${historyTypes})` : range;
  if (input.day) {
    if (!input.client_ids?.length) throw new HistoryInputError("A single day requires an app");
    const discoveryOnly = `${shape} IN (${DISCOVERY_SHAPES.map(value=>`'${value}'`).join(",")})`;
    const discoverySource=`CASE WHEN ${shape}='stream_metadata' THEN ${source} END`;
    const discoveryKind=`CASE WHEN ${shape}='stream_metadata' THEN ${sourceKind} END`;
    const discoveryConnection=`CASE WHEN ${shape}='stream_metadata' THEN ${connection} END`;
    const discoveryRecordKind=`CASE WHEN ${shape}='stream_metadata' THEN coalesce(e.stream_id, ${field("requested_stream",backend)}) END`;
    const discoveryRows = await historyRows<AppReadEntry & { occurrences: number | string }>(`SELECT ${shape} AS shape,
      ${discoverySource} AS source_id, ${discoveryKind} AS source_kind, ${discoveryConnection} AS connection_id,
      ${discoveryRecordKind} AS record_kind,
      MAX(e.occurred_at) AS at, COUNT(*) AS occurrences ${from}
      WHERE ${where} AND e.event_type='disclosure.served' AND ${discoveryOnly}
      GROUP BY ${shape}, ${discoverySource}, ${discoveryKind}, ${discoveryConnection}, ${discoveryRecordKind}
      ORDER BY MAX(e.occurred_at) DESC`,values,backend,query);
    const discovery = discoveryRows.map((row,index)=>({...row,id:`discovery-${index}`,trace_id:"",client_id:input.client_ids?.[0] ?? "",records:null,metric:null,refused:false,reason:null,occurrences:Number(row.occurrences)}));
    const limit = historyLimit(input);
    let pageWhere = where;
    if (cursor) {
      pageWhere += " AND (e.occurred_at < ? OR (e.occurred_at = ? AND e.event_id < ?))";
      values.push(cursor[0], cursor[0], cursor[1]);
    }
    const rows = await historyRows<AppReadEntry & { event_type: string }>(`SELECT e.event_id AS id, e.trace_id, e.occurred_at AS at,
      ${client} AS client_id, ${shape} AS shape, ${source} AS source_id, ${sourceKind} AS source_kind,
      ${connection} AS connection_id, coalesce(e.stream_id, ${field("requested_stream", backend)}) AS record_kind,
      ${records} AS records, ${field("metric", backend)} AS metric, e.event_type, ${reason} AS reason
      ${from} WHERE ${pageWhere} AND e.event_type IN ('disclosure.served','query.rejected')
      AND NOT (e.event_type='disclosure.served' AND coalesce(${shape},'') IN (${DISCOVERY_SHAPES.map(value=>`'${value}'`).join(",")}))
      ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT ?`, [...values, limit + 1], backend, query);
    const data = rows.map(({ event_type, ...row }) => ({ ...row, records: row.records === null ? null : Number(row.records), refused: event_type === "query.rejected" }));
    return { ...historyPage(data, limit, "reads", row => Buffer.from(JSON.stringify([row.at, row.id])).toString("base64url")), discovery };
  }
  const day = historyDaySql("e.occurred_at", backend, input.offset, input.time_zone);
  const disclosure = `e.event_type='disclosure.served' AND coalesce(${shape},'') NOT IN (${DISCOVERY_SHAPES.map(value => `'${value}'`).join(",")})`;
  const refusal = `e.event_type='query.rejected' AND ${reason} IN (${PERMISSION_REFUSALS.map(value => `'${value}'`).join(",")})`;
  // The newest such call per approval over the whole range, so a call is listed once, on its newest day, and an older day's
  // page does not list the same approval again. A data source filter hides them: they are not about one data source.
  const looksOf = input.connection_id ? [] : (await historyRows<{ grant_id: string | null; client_id: string; at: string; day: string }>(`SELECT e.grant_id AS grant_id, ${client} AS client_id,
    MAX(e.occurred_at) AS at, ${historyDaySql("MAX(e.occurred_at)", backend, input.offset, input.time_zone)} AS day
    ${from} WHERE ${where} AND e.event_type='disclosure.served' AND coalesce(${shape},'') IN (${DISCOVERY_SHAPES.map(value=>`'${value}'`).join(",")})
    GROUP BY e.grant_id, ${client}`, values, backend, query))
    .map((row): AppLook => ({ id: `look-${row.grant_id ?? row.client_id}`, client_id: String(row.client_id), grant_id: row.grant_id, day: String(row.day), at: String(row.at) }));
  let page: { dates: string[]; selected: string[]; ids: string[]; where: string; values: unknown[] } | undefined;
  if (input.days !== undefined) {
    // Changes are assigned to the day of the newest event for each decision.
    // Discover that day before paging so an older duplicate never creates a
    // second row on an earlier page.
    const change = `CASE WHEN e.event_type='consent.denied' THEN 'not_allowed' WHEN e.event_type IN ('grant.revoked','grant_package.revoked','client.deleted') THEN 'removed' ELSE 'allowed' END`;
    const latestDay = historyDaySql("MAX(occurred_at)", backend, input.offset, input.time_zone);
    const occupied = await historyRows<{day:string; client_id:string}>(`WITH relevant AS MATERIALIZED (
      SELECT ${day} AS day, ${client} AS client_id, e.trace_id, e.occurred_at, ${change} AS decision,
        CASE WHEN (${disclosure}) OR (${refusal}) THEN 1 ELSE 0 END AS is_read
      ${from} WHERE ${where} AND e.event_type IN (${historyTypes}) AND ((${disclosure}) OR (${refusal}) OR e.event_type IN (${accessTypes}))
    )
    SELECT day, client_id FROM relevant WHERE is_read=1 GROUP BY day, client_id
    UNION ALL
    SELECT ${latestDay} AS day, client_id FROM relevant WHERE is_read=0 GROUP BY trace_id, client_id, decision`,
      values, backend, query);
    const dates = [...new Set(occupied.map(row=>row.day))].sort().reverse();
    const selected = dates.filter(value=>!input.before || value<input.before).slice(0,input.days);
    const bounds = appHistorySql({ ...input, first:selected.at(-1) ?? input.last, last:selected[0] ?? input.last }, backend, subjectId);
    page = { dates, selected, ids:[...new Set(occupied.map(row=>row.client_id))],
      where: `${bounds.where} AND e.event_type IN (${historyTypes})${selected.length ? "" : " AND 1=0"}`, values:bounds.values };
  }
  const groupWhere = page?.where ?? where;
  const groupValues = page?.values ?? values;
  const grouped = await historyRows<Record<string, unknown>>(`SELECT ${day} AS day, ${client} AS client_id,
    ${source} AS source_id, ${sourceKind} AS source_kind, ${connection} AS connection_id,
    SUM(CASE WHEN ${disclosure} THEN 1 ELSE 0 END) AS reads,
    SUM(CASE WHEN ${disclosure} THEN ${records} END) AS records,
    MAX(CASE WHEN ${disclosure} THEN e.occurred_at END) AS last_at,
    MAX(CASE WHEN ${refusal} THEN e.occurred_at END) AS last_refusal_at,
    SUM(CASE WHEN ${refusal} THEN 1 ELSE 0 END) AS permission_refusals
    ${from} WHERE ${groupWhere} AND e.event_type IN ('disclosure.served','query.rejected')
    GROUP BY ${day}, ${client}, ${source}, ${sourceKind}, ${connection}`, groupValues, backend, query);
  const days = new Map<string, AppReadDay>();
  for (const row of grouped) {
    const reads = Number(row.reads); const refused = Number(row.permission_refusals);
    if (!reads && !refused) continue;
    const key = `${row.day}\0${row.client_id}`;
    let entry = days.get(key);
    if (!entry) { entry = { day: String(row.day), client_id: String(row.client_id), reads: 0, across_sources: 0, sources: [], last_at: null, permission_refusals: 0 }; days.set(key, entry); }
    if (row.last_refusal_at && String(row.last_refusal_at) > (entry.last_refusal_at ?? "")) entry.last_refusal_at = String(row.last_refusal_at);
    entry.reads += reads; entry.permission_refusals += refused;
    if (row.last_at && (!entry.last_at || String(row.last_at) > entry.last_at)) entry.last_at = String(row.last_at);
    if (row.source_id && reads) entry.sources.push({ last_at: row.last_at ? String(row.last_at) : null, source_id: String(row.source_id), source_kind: row.source_kind as string | null, connection_id: row.connection_id as string | null, reads, records: row.records === null ? null : Number(row.records) });
    else entry.across_sources += reads;
  }
  for (const entry of days.values()) entry.sources.sort((a,b) => b.reads-a.reads || a.source_id.localeCompare(b.source_id));
  // Fetch all matching events for decisions touching the page: older events
  // contribute sources, and a newer event can move a decision off this page.
  const pageTraces = page ? `WITH page_traces AS MATERIALIZED (SELECT DISTINCT p.trace_id FROM spine_events p LEFT JOIN grants pg ON pg.grant_id=p.grant_id
    WHERE ${page.where.replaceAll(/\be\./g,"p.").replaceAll(/\bg\./g,"pg.")} AND p.event_type IN (${accessTypes}))` : "";
  const changes = await historyRows<AccessChange>(`${pageTraces} SELECT e.event_id AS id, e.trace_id, ${day} AS day,
    e.occurred_at AS at, ${client} AS client_id,
    CASE WHEN e.event_type='consent.denied' THEN 'not_allowed' WHEN e.event_type IN ('grant.revoked','grant_package.revoked','client.deleted') THEN 'removed' ELSE 'allowed' END AS change,
    ${source} AS source_id, ${sourceKind} AS source_kind, ${connection} AS connection_id
    ${from}${page ? " JOIN page_traces t ON t.trace_id=e.trace_id" : ""} WHERE ${where} AND e.event_type IN (${accessTypes})
    ORDER BY e.occurred_at DESC, e.event_id DESC`, page ? [...page.values,...values] : values, backend, query);
  const byDecision = new Map<string,AccessChange>();
  for (const change of changes) {
    const key = `${change.trace_id}\0${change.client_id}\0${change.change}`;
    const existing = byDecision.get(key);
    const source = change.source_id ? {source_id:change.source_id,source_kind:change.source_kind,connection_id:change.connection_id} : null;
    if (!existing) byDecision.set(key,{...change,sources:source ? [source] : []});
    else if (source && !existing.sources?.some(row=>JSON.stringify(row)===JSON.stringify(source))) existing.sources?.push(source);
  }
  const decisions = [...byDecision.values()];
  const ids = [...new Set([...(page?.ids ?? [...days.values()].map(row => row.client_id).concat(changes.map(row=>row.client_id))), ...looksOf.map(row=>row.client_id)])];
  const metadata = ids.length ? await historyRows<{client_id: string; metadata_json: unknown}>(`SELECT client_id, metadata_json FROM oauth_clients WHERE client_id IN (${ids.map(()=>"?").join(",")})`,ids,backend,query) : [];
  // The same evidence Apps uses: a trust signal the server stored on one of this person's grants for the client.
  const signals = ids.length ? await historyRows<{client_id: string; trust_signal_json: unknown}>(`SELECT client_id, trust_signal_json FROM grants WHERE subject_id = ? AND trust_signal_json IS NOT NULL AND client_id IN (${ids.map(()=>"?").join(",")})`,[subjectId,...ids],backend,query) : [];
  const recorded = new Set((await historyRows<{client_id: string}>(CLIENT_DOMAIN_VERIFICATIONS_SQL,[],backend,query)).map(row=>row.client_id));
  const identities: AppAccess[] = ids.map(id => {
    const data = jsonObject(metadata.find(row=>row.client_id===id)?.metadata_json);
    let host: string | null = null;
    try { if (Array.isArray(data.redirect_uris) && typeof data.redirect_uris[0] === "string") host = new URL(data.redirect_uris[0]).hostname; } catch { /* unknown address */ }
    return { client_id: id, client_name: typeof data.client_name === "string" ? data.client_name : "", return_host: host, return_host_from: returnHostFrom(data.redirect_uris, null), returns_to_this_computer: host !== null && ["localhost","127.0.0.1","[::1]"].includes(host), domain_control_verified: hasDomainControlEvidence(id,null,recorded) || signals.some(row=>row.client_id===id && hasDomainControlEvidence(id,row.trust_signal_json)), sources: [], reads_last_7_days: 0 };
  });
  const allData=[...days.values()].sort((a,b)=>b.day.localeCompare(a.day) || (b.last_at ?? "").localeCompare(a.last_at ?? "") || a.client_id.localeCompare(b.client_id));
  const dates=page?.dates ?? [...new Set([...allData.map(row=>row.day),...decisions.map(row=>row.day)])].sort().reverse();
  const eligible=dates.filter(day=>!input.before || day<input.before);
  if(input.days !== undefined && (!Number.isInteger(input.days) || input.days<1 || input.days>366)) throw new HistoryInputError("Invalid day page size");
  const selected=page?.selected ?? eligible;
  const hasMore=selected.length<eligible.length;
  // A look never takes one of the page's days, so a newer day on which an app only looked cannot push an older read or
  // access change onto the next page. A page lists the looks from its oldest day up to `before`; the last page also takes the older ones.
  const lowest = page && hasMore ? selected.at(-1) ?? null : null;
  const looks = looksOf.filter(look => (!input.before || look.day < input.before) && (lowest === null || look.day >= lowest))
    .sort((a,b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  return { mode:"days", identities, data:allData.filter(row=>selected.includes(row.day)),changes:decisions.filter(row=>selected.includes(row.day)),looks,has_more:hasMore,next_cursor:null,
    ...(input.days ? {first_day:dates.at(-1) ?? null,before_day:hasMore ? selected.at(-1) ?? null : null} : {}) };
}

type ReadingRow = {client_id:string|null;source_id:string|null;source_kind:string|null;connection_id:string|null;grant_id:string|null;event_connection:string|null;grant_subject:string|null;last_at:string|null;looked_at:string|null;grant_at:string};

/**
 * The reading rows from the combination index (`SERVED_COMBINATION_INDEX_NAME`), with the same columns, filters and
 * bounds as the statement it replaces (`sourceSql` in readAppReadingProjection).
 *
 * Every served event belongs to one "combination": its grant, app, connection, source, kind, subject, requested
 * connection and query shape. Production has a few thousand combinations and hundreds of thousands of served events,
 * and the statement it replaces visited every event to find, per combination, the newest one. This steps through the
 * index's distinct combinations (one probe each, a "skip scan": PostgreSQL has none built in); the first entry of each
 * is its newest event, so a combination whose newest event is inside the bounds needs no further probe (one more finds
 * the newest inside them otherwise). Its cost follows the number of combinations, not events.
 * The query shape is part of the key, so "newest eligible read" is the head of the combination: eligibility
 * (not discovery, not an owner app, the app and connection filters) is decided per combination, before the probe.
 *
 * The rows are filtered to the person exactly as before (`subject_id`, or a grant that belongs to them); the walk
 * itself reads other people's combinations only as index keys, and nothing leaves it unfiltered.
 */
function combinationReadingSql(input: AppHistoryInput, subjectId: string): { sql: string; params: unknown[] } {
  const [first, end] = historyBounds(input);
  const params: unknown[] = [subjectId, first, end, ...INTERNAL_OWNER_CLIENT_IDS];
  const keyOf = (alias: string) => SERVED_COMBINATION_KEY_COLUMNS.map(column => column.replace(/\b(grant_id|client_id|connector_instance_id|source_id|source_kind|subject_id|data_json)\b/g, `${alias}.$1`));
  const tuple = (alias: string) => keyOf(alias).join(", ");
  const columns = SERVED_COMBINATION_KEY_COLUMNS.map((_, index) => `k${index + 1}`);
  // A key column holds `v` + the value, or `n` for NULL, so an empty string stays a value (as it was when grouped by the column itself).
  const val = (index: number) => `CASE WHEN left(c.k${index}, 1) = 'v' THEN substr(c.k${index}, 2) END`;
  const sameKey = keyOf("e").map((expression, index) => `${expression} = c.${columns[index]}`).join(" AND ");
  let clientScope = `client_id IS NOT NULL AND ${notInternalOwnerClient("client_id", 4)}`;
  if (input.client_ids?.length) {
    params.push(input.client_ids);
    clientScope += ` AND client_id = ANY($${params.length}::text[])`;
  }
  // A call that asked what the app can read is the app's own, whichever data source it named: only the app filter applies.
  const lookScope = `${clientScope} AND shape IN (${DISCOVERY_SHAPES.map(value => `'${value}'`).join(",")})`;
  let scope = `${clientScope} AND shape NOT IN (${DISCOVERY_SHAPES.map(value => `'${value}'`).join(",")})`;
  if (input.connection_id) {
    params.push(input.connection_id);
    scope += ` AND (source_id = $${params.length} OR connection_id = $${params.length})`;
  }
  // `newest` is each combination's first index entry, which is its newest event (the key ends in `occurred_at DESC`).
  // When that lies inside the bounds it is the answer and needs no second probe; otherwise the probe finds the newest
  // event inside them. `OFFSET 0` keeps the planner from copying that expression into each place `at` is used.
  const sql = `WITH RECURSIVE combos(${columns.join(", ")}, newest) AS (
    (SELECT ${tuple("e")}, e.occurred_at FROM spine_events e WHERE e.event_type = 'disclosure.served'
      ORDER BY ${tuple("e")}, e.occurred_at DESC LIMIT 1)
    UNION ALL
    SELECT n.* FROM combos c CROSS JOIN LATERAL (
      SELECT ${tuple("e")}, e.occurred_at FROM spine_events e WHERE e.event_type = 'disclosure.served'
        AND (${tuple("e")}) > (${columns.map(column => `c.${column}`).join(", ")})
      ORDER BY ${tuple("e")}, e.occurred_at DESC LIMIT 1) n
  )
  SELECT client_id, source_id, source_kind, connection_id, grant_id, event_connection, grant_subject,
    MAX(CASE WHEN ${scope} THEN at END) AS last_at, MAX(CASE WHEN ${lookScope} THEN at END) AS looked_at, MAX(at) AS grant_at
  FROM (
    SELECT coalesce(${val(2)}, g.client_id) AS client_id,
      coalesce(${val(3)}, ${val(7)}, ${val(4)}) AS source_id,
      CASE WHEN coalesce(${val(3)}, ${val(7)}) IS NOT NULL THEN 'connector' ELSE ${val(5)} END AS source_kind,
      coalesce(${val(3)}, ${val(7)}) AS connection_id, ${val(1)} AS grant_id,
      ${val(3)} AS event_connection, g.subject_id AS grant_subject, coalesce(${val(8)}, '') AS shape, head.at
    FROM combos c LEFT JOIN grants g ON g.grant_id = ${val(1)}
    CROSS JOIN LATERAL (SELECT CASE WHEN c.newest >= $2 AND c.newest < $3 THEN c.newest ELSE (
        SELECT e.occurred_at FROM spine_events e WHERE e.event_type = 'disclosure.served' AND ${sameKey}
          AND e.occurred_at >= $2 AND e.occurred_at < $3 ORDER BY e.occurred_at DESC LIMIT 1) END AS at OFFSET 0) head
    WHERE head.at IS NOT NULL AND (${val(6)} = $1 OR g.subject_id = $1)
  ) s GROUP BY client_id, source_id, source_kind, connection_id, grant_id, event_connection, grant_subject`;
  return { sql, params };
}

/** Latest disclosed read per app, with source timestamps for the Apps page. */
export async function readAppReadingProjection(subjectId: string, input: AppHistoryInput, backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<{apps: AppLastRead[]; grants: {grant_id:string; connector_instance_id:string|null; last_read_at:string}[]}> {
  // Both statements below group every served event ever written. On a large history the planner puts their cost above
  // `jit_above_cost`, so each run first compiled its plan (a few hundred ms) to save nothing: they read an index and
  // aggregate, which compilation does not speed up. A caller-supplied `query` is left as it is.
  const heavy: HistoryQuery | undefined = query ?? (backend === "postgres" ? postgresQueryWithoutJit : undefined);
  // Once the combination index is valid, one statement gives both what the app list and the source rows need, in time
  // that follows the number of combinations. Until then (a first start after an upgrade builds it in the background)
  // the two statements below run as they always did.
  if (backend === "postgres" && heavy && (await isPostgresReadIndexValid(SERVED_COMBINATION_INDEX_NAME))) {
    const { sql, params } = combinationReadingSql(input, subjectId);
    return projectReading((await heavy(sql, params)).rows as ReadingRow[], subjectId, true);
  }
  const {client,source,sourceKind,connection,shape,values,where,from} = appHistorySql(input,backend,subjectId);
  const eligible = `e.event_type='disclosure.served' AND coalesce(${shape},'') NOT IN (${DISCOVERY_SHAPES.map(value=>`'${value}'`).join(",")})`;
  // The direct-client branch can seek the partial (client_id, occurred_at)
  // index. Older events without client attribution fall back through grants.
  const latest = await historyRows<{client_id:string;direct_at:string|null;fallback_at:string|null}>(`WITH clients AS MATERIALIZED (
    SELECT client_id FROM grants WHERE subject_id=? AND client_id IS NOT NULL
    UNION SELECT DISTINCT client_id FROM spine_events WHERE event_type='disclosure.served' AND client_id IS NOT NULL
  ), fallback AS MATERIALIZED (
    SELECT g.client_id, MAX(e.occurred_at) AS last_at ${from}
    WHERE ${where} AND ${eligible} AND e.client_id IS NULL GROUP BY g.client_id
  ) SELECT c.client_id, (SELECT e.occurred_at ${from} WHERE ${where} AND ${eligible}
    AND e.client_id=c.client_id AND e.client_id IS NOT NULL ORDER BY e.occurred_at DESC LIMIT 1) AS direct_at,
    fallback.last_at AS fallback_at FROM clients c LEFT JOIN fallback ON fallback.client_id=c.client_id
    WHERE ${notInternalOwnerClient("c.client_id")}`,
    [subjectId,...values,...values,...INTERNAL_OWNER_CLIENT_IDS],backend,heavy);
  const [first,end] = historyBounds(input);
  let appScope = `${client} IS NOT NULL AND ${notInternalOwnerClient(client)}`;
  const sourceValues: unknown[] = [...INTERNAL_OWNER_CLIENT_IDS];
  if (input.client_ids?.length) { appScope += ` AND ${client} IN (${input.client_ids.map(()=>"?").join(",")})`; sourceValues.push(...input.client_ids); }
  // A call that asked what the app can read is the app's own, whichever data source it named: only the app filter applies.
  const lookScope = `e.event_type='disclosure.served' AND coalesce(${shape},'') IN (${DISCOVERY_SHAPES.map(value=>`'${value}'`).join(",")}) AND ${client} IS NOT NULL AND ${notInternalOwnerClient(client)}${input.client_ids?.length ? ` AND ${client} IN (${input.client_ids.map(()=>"?").join(",")})` : ""}`;
  const lookValues: unknown[] = [...INTERNAL_OWNER_CLIENT_IDS, ...(input.client_ids ?? [])];
  if (input.connection_id) { appScope += ` AND (${source}=? OR ${connection}=?)`; sourceValues.push(input.connection_id,input.connection_id); }
  const sourceSql = (clientPredicate: string) => `SELECT ${client} AS client_id, ${source} AS source_id, ${sourceKind} AS source_kind,
    ${connection} AS connection_id, e.grant_id, e.connector_instance_id AS event_connection, g.subject_id AS grant_subject,
    MAX(CASE WHEN ${eligible} AND ${appScope} THEN e.occurred_at END) AS last_at, MAX(CASE WHEN ${lookScope} THEN e.occurred_at END) AS looked_at, MAX(e.occurred_at) AS grant_at ${from}
    WHERE e.occurred_at>=? AND e.occurred_at<? AND (e.subject_id=? OR g.subject_id=?) AND e.event_type='disclosure.served' AND ${clientPredicate}
    GROUP BY ${client}, ${source}, ${sourceKind}, ${connection}, e.grant_id, e.connector_instance_id, g.subject_id`;
  const sourceParams=[...sourceValues,...lookValues,first,end,subjectId,subjectId];
  const rows = await historyRows<ReadingRow>(
    backend === "sqlite" ? `${sourceSql("e.client_id IS NOT NULL")} UNION ALL ${sourceSql("e.client_id IS NULL AND e.grant_id IS NOT NULL")}` : sourceSql("1=1"),
    backend === "sqlite" ? [...sourceParams,...sourceParams] : sourceParams,backend,heavy);
  const apps = new Map(latest.map(row=>({client_id:row.client_id,last_at:[row.direct_at,row.fallback_at].filter((at): at is string=>Boolean(at)).sort().at(-1) ?? null,looked_at:null,sources:[]} as AppLastRead)).filter(row=>row.last_at).map(row=>[row.client_id,row]));
  return projectReading(rows, subjectId, false, apps);
}

/**
 * The apps (each with the newest read per source) and the newest read per grant and connection, from the reading rows.
 * `deriveApps`: the app list comes from the same rows (an app's last read is its newest row's `last_at`), because the
 * combination-index statement returns no separate list; apps then come out in client id order.
 */
function projectReading(rows: ReadingRow[], subjectId: string, deriveApps: boolean, given?: Map<string,AppLastRead>): {apps: AppLastRead[]; grants: {grant_id:string; connector_instance_id:string|null; last_read_at:string}[]} {
  const apps = given ?? new Map<string,AppLastRead>();
  for (const row of rows) {
    // An empty client id is an app of its own here, as in the older app list (only a missing one is skipped).
    if (row.client_id === null) continue;
    // The app list comes from these rows only when no other statement gave it; the call that asked what an app can
    // read is read from them either way, and makes an app of its own when nothing else did (it read no records).
    if (deriveApps && row.last_at) {
      const app = apps.get(row.client_id);
      if (!app) apps.set(row.client_id, {client_id:row.client_id,last_at:row.last_at,looked_at:null,sources:[]});
      else if (row.last_at > (app.last_at ?? "")) app.last_at = row.last_at;
    }
    if (row.looked_at) {
      let app = apps.get(row.client_id);
      if (!app) { app = {client_id:row.client_id,last_at:null,looked_at:null,sources:[]}; apps.set(row.client_id, app); }
      if (row.looked_at > (app.looked_at ?? "")) app.looked_at = row.looked_at;
    }
  }
  const grants = new Map<string,{grant_id:string;connector_instance_id:string|null;last_read_at:string}>();
  for (const row of rows) {
    if (row.grant_id && row.grant_subject === subjectId) {
      const key=JSON.stringify([row.grant_id,row.event_connection]);
      const existing=grants.get(key);
      if (!existing || row.grant_at > existing.last_read_at) grants.set(key,{grant_id:row.grant_id,connector_instance_id:row.event_connection,last_read_at:row.grant_at});
    }
    if (row.client_id && row.source_id && row.last_at) {
      const sources=apps.get(row.client_id)?.sources;
      const existing=sources?.find(source=>source.source_id===row.source_id && source.source_kind===row.source_kind && source.connection_id===row.connection_id);
      if (existing && row.last_at > (existing.last_at ?? "")) existing.last_at=row.last_at;
      else if (!existing) sources?.push({source_id:row.source_id,source_kind:row.source_kind,connection_id:row.connection_id,last_at:row.last_at});
    }
  }
  const list = [...apps.values()];
  if (deriveApps) list.sort((a,b) => (a.client_id < b.client_id ? -1 : a.client_id > b.client_id ? 1 : 0));
  return {apps:list,grants:[...grants.values()]};
}

export async function readAppLastReads(subjectId: string, input: AppHistoryInput, backend: HistoryBackend = historyBackend(), query?: HistoryQuery): Promise<AppLastRead[]> {
  return (await readAppReadingProjection(subjectId,input,backend,query)).apps;
}

export const READ_RECORD_SAMPLE_LIMIT = 12;
export interface ReadRecordReference {
  connection_id: string;
  stream: string;
  record_id: string;
}
export type AppReadScope = { grant_ids: string[]; client_ids?: never } | { client_ids: string[]; grant_ids?: never };
export interface RecentAppRecords {
  latest: { count: number; source_names: string[]; records_sample: ReadRecordReference[] } | null;
  records_sample: ReadRecordReference[];
}

function storedRecordSample(value: unknown): ReadRecordReference[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.slice(0, READ_RECORD_SAMPLE_LIMIT).flatMap(item => {
    const { connection_id, stream, record_id } = jsonObject(item);
    return typeof connection_id === "string" && typeof stream === "string" && typeof record_id === "string"
      ? [{ connection_id, stream, record_id }]
      : [];
  });
}

/** Read proof stays in the same owner partition as Activity. */
export async function readRecentAppRecords(
  subjectId: string,
  scope: AppReadScope,
  backend = historyBackend()
): Promise<RecentAppRecords> {
  const ids = scope.grant_ids ?? scope.client_ids;
  if (!ids.length || ids.length > 100) {
    throw new HistoryInputError("A grant or app is required");
  }
  const client = "coalesce(e.client_id, g.client_id)";
  const column = scope.grant_ids ? "e.grant_id" : client;
  const shape = field("query_shape", backend);
  const rows = await historyRows<{ data_json: unknown; connection_id: string | null }>(
    `SELECT e.data_json, e.connector_instance_id AS connection_id
      FROM spine_events e LEFT JOIN grants g ON g.grant_id=e.grant_id
      WHERE coalesce(e.subject_id, g.subject_id) = ? AND ${notInternalOwnerClient(client)}
        AND ${column} IN (${ids.map(() => "?").join(",")})
        AND e.event_type = 'disclosure.served' AND e.actor_type = 'client'
        AND ${shape} IN ('search', 'search_semantic', 'search_hybrid', 'record_list', 'record_detail')
        AND ${appReadCountSql(backend)} > 0
      ORDER BY e.occurred_at DESC, e.event_seq DESC LIMIT ?`,
    [subjectId, ...INTERNAL_OWNER_CLIENT_IDS, ...ids, READ_RECORD_SAMPLE_LIMIT],
    backend
  );
  const [first] = rows;
  if (!first) {
    return { latest: null, records_sample: [] };
  }

  const latest = jsonObject(first.data_json);
  const latestSample = storedRecordSample(latest.records_sample);
  const otherSources: string[] = Array.isArray(latest.other_record_source_ids)
    ? latest.other_record_source_ids.filter((id): id is string => typeof id === "string")
    : [];
  const latestSourceIds = [...new Set([
    ...latestSample.map(record => record.connection_id),
    ...otherSources,
  ])];
  if (!latestSourceIds.length && first.connection_id) {
    latestSourceIds.push(first.connection_id);
  }
  const samples = rows.flatMap(row => storedRecordSample(jsonObject(row.data_json).records_sample));
  const sourceIds = [...new Set([...latestSourceIds, ...samples.map(record => record.connection_id)])];
  const sources = sourceIds.length ? await historyRows<{ connector_instance_id: string; display_name: string }>(
    `SELECT connector_instance_id, display_name FROM connector_instances
      WHERE owner_subject_id = ? AND connector_instance_id IN (${sourceIds.map(() => "?").join(",")})`,
    [subjectId, ...sourceIds], backend
  ) : [];
  const names = new Map(sources.map(source => [source.connector_instance_id, source.display_name]));
  const owned = (record: ReadRecordReference) => names.has(record.connection_id);
  const unique = new Map<string, ReadRecordReference>();
  for (const record of samples) {
    if (!owned(record)) {
      continue;
    }
    const key = JSON.stringify([record.connection_id, record.stream, record.record_id]);
    if (!unique.has(key)) {
      unique.set(key, record);
    }
    if (unique.size === READ_RECORD_SAMPLE_LIMIT) {
      break;
    }
  }
  return {
    latest: {
      count: Number(latest.record_count),
      source_names: latestSourceIds.map(id => names.get(id)).filter((name): name is string => Boolean(name)),
      records_sample: latestSample.filter(owned),
    },
    records_sample: [...unique.values()],
  };
}
