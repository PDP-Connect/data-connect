// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Substrate implementations for the `rs.explore.timeline` operation.
 *
 * Wires `executeExploreTimeline` (operations/rs-explore-timeline) to the
 * configured storage backend (SQLite or Postgres), implementing the
 * `ExploreTimelineDependencies` contract.
 *
 * Two concrete implementations:
 *   - `sqliteExploreTimelineDeps` — uses `iterateDynamicSqlAcknowledged`
 *     over the SQLite `records` table.
 *   - `postgresExploreTimelineDeps` — uses `postgresQuery` over the PG
 *     `records` table.
 *
 * A factory `buildExploreTimelineDeps()` dispatches to the correct backend.
 *
 * Boundary rules:
 *   - This module speaks directly to storage; it MUST NOT import operations/
 *     modules or HTTP route modules. It is the "server" side of the
 *     operations dependency-injection seam.
 *   - SQL injected here uses ONLY parameterized placeholders for values.
 *     Column/table names come from the fixed schema.
 */

import { firstDayStartingAtOrAfter, startOfZoneDayMs, zoneDayOfMs } from "@pdpp/display/zone";
import { streamFeedRole } from "@pdpp/connector-protocol";
import {
  appendPostgresBrowsePredicate, appendSqliteBrowsePredicate, declaredRecordContentFields,
  postgresDeclaredContentSql, RECORD_TEXT_SPACE, sqliteDeclaredContentSql,
} from "./browse-content.ts";
import { randomUUID } from "node:crypto";
import { recordPlacement } from "../vendor/display/src/record/record-placement.ts";
import { execDynamicSqlAcknowledged, iterateDynamicSqlAcknowledged } from "../lib/db.ts";
import type {
  ExploreRecordBucketGranularity,
  ExploreRecordBucketQueryInput,
  ExploreRecordBucketSparseRow,
  ExploreRecordBucketsDependencies,
} from "../operations/rs-explore-record-buckets/index.ts";
import { compareRowsForDirection } from "../operations/rs-explore-timeline/index.ts";
import type {
  CountNewSinceSnapshotInput,
  ExploreTimelineDependencies,
  ExploreTimelinePartition,
  PartitionPageInput,
  PartitionPageResult,
  PartitionRow,
  PlacementMode,
  UpcomingFetchInput,
  UpcomingFetchResult,
  UpcomingPartitionPosition,
} from "../operations/rs-explore-timeline/index.ts";
import { orderedBucketStarts, parseStoredPlacementMs } from "../operations/rs-explore-record-buckets/zone.ts";
import { mapWithConcurrency } from "./concurrency.ts";
import { projectTimelineChildLines } from "./explore-child-lines.ts";
import type { RelationKeyIndexSession } from "./postgres-relation-key-indexes.ts";
import { type ChildKeyRow, postgresChildKeyReady, scopedChildKeyRowsSql } from "./records-child-key-index.ts";
import { jsonPathForTopLevelField } from "./record-filters.ts";
import { parentFactsJson, parentFactsQuery, projectParentFacts } from "./explore-parent-facts.ts";
import { getDb } from "./db.ts";
import {
  type PersonScope,
  postgresPersonConnectionFilter,
  requirePersonScope,
  sqlitePersonConnectionFilter,
} from "./person-scope.ts";
import { isPostgresReadIndexValid, isPostgresStorageBackend, PLACEMENT_MISSING_INDEX_NAME, PLACEMENT_TIME_INDEX_NAME, postgresQuery, wasPlacementTimeIndexSeenValid } from "./postgres-storage.ts";

// Wall-clock helper. Isolated so the cursor TTL has a single time source.
function nowMs(): number {
  return Date.now();
}

// ---------------------------------------------------------------------------
// Server-side cursor store
// ---------------------------------------------------------------------------
//
// The Explore composite cursor blob is O(partition-count) and overflows proxy
// URL limits at scale (HTTP 431 — see
// docs/research/explore-cursor-431-diagnosis-2026-06-20.md). We persist the blob
// server-side keyed by a short opaque handle so only the handle travels in the
// URL. The blob is INERT data we already produced; storing it changes nothing
// about the merge/snapshot contract. Handles are single-snapshot-scoped and
// disposable: a stale/expired/unknown handle resolves to null and the operation
// returns a typed invalid_cursor 400, the console then restarts Explore from the top.

const CURSOR_HANDLE_PREFIX = "ecr1_";
const EXPLORE_PLACEMENT_SQL = "COALESCE(NULLIF(semantic_time, ''), first_copied_at)";
// What the PostgreSQL reads place a record by until idx_pg_records_placement_time is valid: the expression the older
// idx_pg_records_semantic_time serves, so the first start after an upgrade does not scan `records` while that index builds.
const EXPLORE_PLACEMENT_FALLBACK_SQL = "COALESCE(NULLIF(semantic_time, ''), emitted_at)";

/**
 * How PostgreSQL reads place records right now: by first-copy time once its index is valid, else by the older key. An
 * operation asks once (ExploreTimelineDependencies.placementMode) and pins the answer into every read and cursor.
 */
export async function postgresPlacementMode(): Promise<PlacementMode> {
  if (await isPostgresReadIndexValid(PLACEMENT_TIME_INDEX_NAME)) return "placed";
  // "Not valid" is also the answer in the first moments of each start, before the expected definitions are known. The
  // older index is dropped once the other is valid, and then the older order has no index at all.
  return wasPlacementTimeIndexSeenValid() ? "placed" : "emitted";
}

/** The placement expression of a mode. The one place a mode becomes SQL. */
export function placementSqlFor(mode: PlacementMode): string {
  return mode === "emitted" ? EXPLORE_PLACEMENT_FALLBACK_SQL : EXPLORE_PLACEMENT_SQL;
}

/**
 * The expression a PostgreSQL read uses: the mode its operation pinned, or, for a read that is one statement (record
 * buckets) or a caller outside an operation, the mode as it is now. The only place that picks a read's expression.
 */
async function postgresPlacementSql(pinned?: PlacementMode): Promise<string> {
  return placementSqlFor(pinned ?? (await postgresPlacementMode()));
}
// Retain cursor blobs for a generous browsing session. A handle older than this
// is treated as expired; the console restarts Explore from the top to anchor a fresh snapshot.
const CURSOR_TTL_SECONDS = 24 * 60 * 60;

function newCursorHandle(): string {
  // randomUUID is available in the reference runtime (used elsewhere for ids).
  return `${CURSOR_HANDLE_PREFIX}${randomUUID().replace(/-/g, "")}`;
}

function sqliteSaveCursorBlob(blob: string): string {
  execDynamicSqlAcknowledged(
    `CREATE TABLE IF NOT EXISTS explore_cursor_store (
       handle TEXT PRIMARY KEY,
       blob TEXT NOT NULL,
       created_at INTEGER NOT NULL
     )`
  );
  const handle = newCursorHandle();
  const now = Math.floor(nowMs() / 1000);
  execDynamicSqlAcknowledged("INSERT INTO explore_cursor_store (handle, blob, created_at) VALUES (?, ?, ?)", [
    handle,
    blob,
    now,
  ]);
  // Opportunistic prune of expired rows so the table stays small.
  execDynamicSqlAcknowledged("DELETE FROM explore_cursor_store WHERE created_at < ?", [now - CURSOR_TTL_SECONDS]);
  return handle;
}

function sqliteLoadCursorBlob(handle: string): string | null {
  const cutoff = Math.floor(nowMs() / 1000) - CURSOR_TTL_SECONDS;
  for (const row of iterateDynamicSqlAcknowledged<{ blob: string }>(
    "SELECT blob FROM explore_cursor_store WHERE handle = ? AND created_at >= ?",
    [handle, cutoff]
  )) {
    return row.blob;
  }
  return null;
}

let postgresCursorTableReady = false;

async function postgresEnsureCursorTable(): Promise<void> {
  if (postgresCursorTableReady) {
    return;
  }
  await postgresQuery(
    `CREATE TABLE IF NOT EXISTS explore_cursor_store (
       handle TEXT PRIMARY KEY,
       blob TEXT NOT NULL,
       created_at BIGINT NOT NULL
     )`,
    []
  );
  postgresCursorTableReady = true;
}

async function postgresSaveCursorBlob(blob: string): Promise<string> {
  await postgresEnsureCursorTable();
  const handle = newCursorHandle();
  const now = Math.floor(nowMs() / 1000);
  await postgresQuery("INSERT INTO explore_cursor_store (handle, blob, created_at) VALUES ($1, $2, $3)", [
    handle,
    blob,
    now,
  ]);
  await postgresQuery("DELETE FROM explore_cursor_store WHERE created_at < $1", [now - CURSOR_TTL_SECONDS]);
  return handle;
}

async function postgresLoadCursorBlob(handle: string): Promise<string | null> {
  await postgresEnsureCursorTable();
  const cutoff = Math.floor(nowMs() / 1000) - CURSOR_TTL_SECONDS;
  const result = await postgresQuery("SELECT blob FROM explore_cursor_store WHERE handle = $1 AND created_at >= $2", [
    handle,
    cutoff,
  ]);
  const row = result.rows[0] as { blob: string } | undefined;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  return row?.blob ?? null;
}

// A device can still upload a retired kind for compatibility. Only kinds in
// its active declaration belong in the owner's timeline and counts.
function ownerTimelineKindPredicate(declaredKinds: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM connector_instances AS source
    JOIN connectors AS registered ON registered.connector_id = source.connector_id
    WHERE source.connector_instance_id = records.connector_instance_id
      AND source.source_kind = 'local_device'
      AND NOT EXISTS (${declaredKinds})
  )`;
}

const SQLITE_OWNER_TIMELINE_KIND = ownerTimelineKindPredicate(
  "SELECT 1 FROM json_each(registered.manifest, '$.streams') AS kind WHERE json_extract(kind.value, '$.name') = records.stream"
);
const POSTGRES_OWNER_TIMELINE_KIND = ownerTimelineKindPredicate(
  "SELECT 1 FROM jsonb_array_elements(registered.manifest->'streams') AS kind WHERE kind->>'name' = records.stream"
);

function browseManifestLookup(person: PersonScope, instance: string, backend: "sqlite" | "postgres") {
  const [connectionParam, ownerParam] = backend === "sqlite" ? ["?", "?"] : ["$1", "$2"];
  return {
    sql: `SELECT registered.manifest
          FROM connector_instances AS instance
          JOIN connectors AS registered ON registered.connector_id = instance.connector_id
          WHERE instance.connector_instance_id = ${connectionParam}
            AND instance.owner_subject_id = ${ownerParam}`,
    params: [instance, person.personId],
  };
}

/** A stream's declaration plus its siblings: readable children are declared on the siblings. */
interface BrowseDeclaration {
  readonly stream: unknown;
  readonly streams: readonly unknown[];
}

type TimelineBrowseStream = (instance: string, stream: string) => BrowseDeclaration | undefined;
type AsyncTimelineBrowseStream = (instance: string, stream: string) => Promise<BrowseDeclaration | undefined>;

/**
 * The declarations of the connections one request reads. Listing the partitions returns them in the same
 * statement (no extra read); a request that never listed them (the upcoming page) reads one connection's
 * manifest on demand. The count only ever sees connections the request listed, so a connection whose first
 * record arrives mid-request is in neither the pages nor the count.
 */
interface BrowseStore {
  readonly enabled: boolean;
  /** True once the request enumerated its connections' declarations (the listing or the no-list batch). Warming one connection's cache entry does not set it. */
  listed: boolean;
  /** One in-flight manifest read per connection, so sibling streams read concurrently share a statement. */
  readonly pending: Map<string, Promise<void>>;
  readonly streamsByInstance: Map<string, readonly unknown[]>;
}

function newBrowseStore(enabled: boolean): BrowseStore {
  return { enabled, listed: false, pending: new Map(), streamsByInstance: new Map() };
}

function rememberManifests(store: BrowseStore, rows: readonly RecentBrowseManifest[]): void {
  for (const { instance, manifest } of rows) {
    const parsed = (typeof manifest === "string" ? JSON.parse(manifest) : manifest) as { streams?: unknown[] } | null;
    store.streamsByInstance.set(instance, Array.isArray(parsed?.streams) ? parsed.streams : []);
  }
}

function declarationFromStore(store: BrowseStore, instance: string, stream: string): BrowseDeclaration | undefined {
  const streams = store.streamsByInstance.get(instance);
  return store.enabled && streams ? { stream: streams.find((entry) => (entry as { name?: unknown }).name === stream), streams } : undefined;
}

function sqliteBrowseDeclarations(store: BrowseStore, person: PersonScope): TimelineBrowseStream {
  return (instance, stream) => {
    if (!store.enabled) return undefined;
    if (!store.streamsByInstance.has(instance)) {
      const { sql, params } = browseManifestLookup(person, instance, "sqlite");
      const row = getDb().prepare(sql).get(...params) as { manifest?: unknown } | undefined;
      rememberManifests(store, [{ instance, manifest: row?.manifest }]);
    }
    return declarationFromStore(store, instance, stream);
  };
}

function postgresBrowseDeclarations(store: BrowseStore, person: PersonScope): AsyncTimelineBrowseStream {
  return async (instance, stream) => {
    if (!store.enabled) return undefined;
    if (!store.streamsByInstance.has(instance)) {
      let read = store.pending.get(instance);
      if (!read) {
        const { sql, params } = browseManifestLookup(person, instance, "postgres");
        read = postgresQuery(sql, params).then(({ rows }) => {
          rememberManifests(store, [{ instance, manifest: rows[0]?.manifest }]);
        });
        store.pending.set(instance, read);
        // A failed read is not kept: the next lookup tries again.
        read.catch(() => store.pending.delete(instance));
      }
      await read;
    }
    return declarationFromStore(store, instance, stream);
  };
}

// ---------------------------------------------------------------------------
// SQLite substrate
// ---------------------------------------------------------------------------

/**
 * SQLite implementation. The `records` table has columns:
 *   id (INTEGER PRIMARY KEY AUTOINCREMENT = rowid alias), connector_id,
 *   connector_instance_id, stream, record_key, record_json, emitted_at, deleted
 *
 * We use `connector_instance_id` as the partition key so multiple accounts from
 * the same connector type stay distinct. We return BOTH `connector_instance_id`
 * (as `connectorId`) and `connector_id` (as `connectorType`) so the merge can
 * emit both identities on every record without a join.
 *
 * Snapshot stability: uses MAX(id) (the monotonic ingest sequence) as the snapshot
 * anchor, not MAX(emitted_at). This correctly excludes backfilled records that are
 * ingested after the snapshot but carry an older emitted_at.
 *
 * Keyset cursor: (semantic_time DESC, record_key DESC), where semantic_time is
 * COALESCE(NULLIF(semantic_time, ''), first_copied_at); rows without either are not in this timeline.
 * ISO-8601 strings compare lexicographically =
 * chronologically for UTC timestamps. Membership stays on id <= snapshotSeq.
 *
 * Partition enumeration: NO LIMIT applied. Personal servers have at most thousands
 * of (connector_instance_id, stream) pairs, and the list steps from pair to pair
 * in an index. A cap would silently hide records in overflow partitions.
 */
interface ExploreTimelineScope {
  readonly connectionIds?: readonly string[];
  /** Connection ids to EXCLUDE (NOT IN), applied alongside the include scope. */
  readonly excludeConnectionIds?: readonly string[];
  /** Stream names to EXCLUDE (NOT IN), applied alongside the include scope. */
  readonly excludeStreams?: readonly string[];
  readonly streams?: readonly string[];
}

type ExploreTimelineScopeKey = keyof Pick<
  ExploreTimelineScope,
  "connectionIds" | "streams" | "excludeConnectionIds" | "excludeStreams"
>;

const SQLITE_SCOPE_RULES: readonly {
  readonly key: ExploreTimelineScopeKey;
  readonly clause: (placeholderList: string) => string;
}[] = [
  { clause: (placeholders) => `connector_instance_id IN (${placeholders})`, key: "connectionIds" },
  { clause: (placeholders) => `stream IN (${placeholders})`, key: "streams" },
  { clause: (placeholders) => `connector_instance_id NOT IN (${placeholders})`, key: "excludeConnectionIds" },
  { clause: (placeholders) => `stream NOT IN (${placeholders})`, key: "excludeStreams" },
];

const POSTGRES_SCOPE_RULES: readonly {
  readonly key: ExploreTimelineScopeKey;
  readonly clause: (parameterIndex: number) => string;
}[] = [
  { clause: (index) => `connector_instance_id = ANY($${index}::text[])`, key: "connectionIds" },
  { clause: (index) => `stream = ANY($${index}::text[])`, key: "streams" },
  { clause: (index) => `connector_instance_id <> ALL($${index}::text[])`, key: "excludeConnectionIds" },
  { clause: (index) => `stream <> ALL($${index}::text[])`, key: "excludeStreams" },
];

// Every query in this module reads one person's records: the person filter is
// added first and is not optional.
function appendSqlitePerson(whereParts: string[], binds: (string | number)[], person: PersonScope): void {
  const filter = sqlitePersonConnectionFilter(person);
  whereParts.push(filter.sql);
  binds.push(...filter.binds);
}

function appendPostgresPerson(
  whereParts: string[],
  params: (string | number | readonly string[])[],
  person: PersonScope
): void {
  const filter = postgresPersonConnectionFilter(person, params.length + 1);
  params.push(filter.param);
  whereParts.push(filter.sql);
}

function appendSqliteScope(
  whereParts: string[],
  binds: (string | number)[],
  person: PersonScope,
  scope: ExploreTimelineScope | undefined
): void {
  appendSqlitePerson(whereParts, binds, person);
  for (const rule of SQLITE_SCOPE_RULES) {
    const values = scope?.[rule.key];
    if (!values || values.length === 0) {
      continue;
    }
    whereParts.push(rule.clause(values.map(() => "?").join(", ")));
    binds.push(...values);
  }
}

function appendPostgresScope(
  whereParts: string[],
  params: (string | number | readonly string[])[],
  person: PersonScope,
  scope: ExploreTimelineScope | undefined
): void {
  appendPostgresPerson(whereParts, params, person);
  for (const rule of POSTGRES_SCOPE_RULES) {
    const values = scope?.[rule.key];
    if (!values || values.length === 0) {
      continue;
    }
    params.push(values);
    whereParts.push(rule.clause(params.length));
  }
}

function parseSqliteRecordJson(recordJson: string): unknown {
  try {
    return JSON.parse(recordJson);
  } catch {
    return null;
  }
}

function parsePostgresRecordJson(recordJson: unknown): unknown {
  if (recordJson !== null && typeof recordJson === "object") {
    return recordJson; // Postgres already parses JSONB
  }
  if (typeof recordJson !== "string") {
    return null;
  }
  return parseSqliteRecordJson(recordJson);
}

function sqliteListPartitions(person: PersonScope, scope: ExploreTimelineScope | undefined, store: BrowseStore): readonly ExploreTimelinePartition[] {
  // REVIEWED-DYNAMIC: no caller-controlled text; every value is bound.
  // No LIMIT: all partitions must be enumerable so every record is reachable.
  // The same loose index scan as `postgresListPartitions`, for the same reason: DISTINCT reads every live record. It
  // steps from connection to connection and, in each, from kind to kind that has a live record, all in
  // idx_records_canonical_count. The person and the scope are checked on the pairs it found, not record by record.
  // The connector id is that of one live record: a kind has one connector per connection.
  const whereParts: string[] = [];
  const binds: (string | number)[] = [];
  appendSqliteScope(whereParts, binds, person, scope);
  const walk = `WITH RECURSIVE connections(id) AS (
      SELECT min(connector_instance_id) FROM records
      UNION ALL
      SELECT (SELECT min(r.connector_instance_id) FROM records AS r WHERE r.connector_instance_id > prior.id)
      FROM connections AS prior WHERE prior.id IS NOT NULL
    ), kinds(id, stream) AS (
      SELECT c.id, (SELECT min(r.stream) FROM records AS r WHERE r.connector_instance_id = c.id AND r.deleted = 0)
      FROM connections AS c WHERE c.id IS NOT NULL
      UNION ALL
      SELECT prior.id, (SELECT min(r.stream) FROM records AS r WHERE r.connector_instance_id = prior.id AND r.deleted = 0 AND r.stream > prior.stream)
      FROM kinds AS prior WHERE prior.stream IS NOT NULL
    ), found AS (
      SELECT id AS connector_instance_id, stream,
             (SELECT r.connector_id FROM records AS r WHERE r.connector_instance_id = kinds.id AND r.deleted = 0 AND r.stream = kinds.stream LIMIT 1) AS connector_id
      FROM kinds WHERE stream IS NOT NULL
    )`;
  const partitions = `SELECT connector_instance_id AS connectorId, connector_id AS connectorType, stream
    FROM found AS records
    WHERE ${whereParts.join(" AND ")} AND ${SQLITE_OWNER_TIMELINE_KIND}`;
  // With browse on, the same statement also returns the manifest of each listed connection, once.
  const sql = store.enabled
    ? `${walk}, parts AS (${partitions})
       SELECT 'p' AS kind, connectorId, connectorType, stream, NULL AS manifest FROM parts
       UNION ALL
       SELECT 'm', instance.connector_instance_id, NULL, NULL, registered.manifest
       FROM connector_instances AS instance JOIN connectors AS registered ON registered.connector_id = instance.connector_id
       WHERE instance.connector_instance_id IN (SELECT connectorId FROM parts)`
    : `${walk} ${partitions}`;
  const results: ExploreTimelinePartition[] = [];
  const manifests: RecentBrowseManifest[] = [];
  for (const row of iterateDynamicSqlAcknowledged<{ kind?: string; connectorId: string; connectorType: string; stream: string; manifest?: unknown }>(
    sql,
    binds
  )) {
    if (row.kind === "m") manifests.push({ instance: row.connectorId, manifest: row.manifest });
    else results.push({ connectorId: row.connectorId, connectorType: row.connectorType, stream: row.stream });
  }
  if (store.enabled) {
    rememberManifests(store, manifests);
    store.listed = true;
  }
  return results;
}

function sqliteFetchSnapshotAnchor(person: PersonScope): { snapshotSeq: number } | null {
  // REVIEWED-DYNAMIC: aggregate query, no caller-controlled values.
  // MAX(id) gives the monotonic ingest sequence — the ONLY value this returns;
  // snapshot_at is the operation's captured wall clock, never a record aggregate
  // (see CompositeCursorPayload doc in operations/rs-explore-timeline/index.ts).
  const whereParts = ["deleted = 0"];
  const binds: (string | number)[] = [];
  appendSqlitePerson(whereParts, binds, person);
  const sql = `SELECT MAX(id) AS maxSeq FROM records WHERE ${whereParts.join(" AND ")}`;
  for (const row of iterateDynamicSqlAcknowledged<{ maxSeq: number | null }>(sql, binds)) {
    if (row.maxSeq === null || row.maxSeq === undefined) {
      return null;
    }
    return { snapshotSeq: row.maxSeq };
  }
  return null;
}

type PartitionPageDirection = "asc" | "desc";

const PARTITION_PAGE_DIRECTION_SQL: Record<PartitionPageDirection, { readonly order: string; readonly seek: string }> =
  {
    asc: { order: "ASC", seek: ">" },
    desc: { order: "DESC", seek: "<" },
  };

function partitionPageDirection(input: PartitionPageInput): PartitionPageDirection {
  return input.direction === "asc" ? "asc" : "desc";
}

function partitionPageCursorValues(
  afterPosition: PartitionPageInput["afterPosition"]
): readonly [string, string, string] | null {
  if (afterPosition === null || afterPosition.lastSemanticTime === null || afterPosition.lastRecordKey === null) {
    return null;
  }
  return [afterPosition.lastSemanticTime, afterPosition.lastSemanticTime, afterPosition.lastRecordKey];
}

// The stored key and the seek cursor keep their original spelling. Only membership
// changes. Retain a plain index bound and refine it at the viewer's day boundary.
function placementBound(
  expression: string,
  op: "<=" | ">",
  instant: string,
  zone: string | undefined,
  bind: (value: string) => string
): string {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) return `${expression} ${op} ${bind(instant)}`;
  const day = zoneDayOfMs(ms, zone ?? "UTC");
  const broad = (op === "<=" ? day > instant : day < instant) ? day : instant;
  const limit = bind(broad);
  return `${expression} ${op} ${limit} AND ${expression} ${op} CASE WHEN length(${expression}) = 10 THEN ${bind(day)} ELSE ${bind(instant)} END`;
}

const HOUR_MS = 3_600_000;

/** How a database reads the moment of a stored time, and of an edge we give it (always UTC, one placeholder). */
interface MomentSql {
  readonly stored: (expression: string) => string;
  readonly given: (placeholder: string) => string;
}

/**
 * One edge of a "[start, end)" range over stored times in any spelling. A written day is compared as a day in the
 * viewer's zone, a time with an offset as the moment it names, any other time as UTC text. `moment.stored` answers null for an
 * offset the database cannot read ("+05" on SQLite); such a time is compared as text too.
 * The first condition is a plain bound for the index: a written clock is at most 12 hours behind UTC and 14 ahead.
 */
function rangeEdge(
  expression: string,
  op: ">=" | "<",
  instant: string,
  zone: string | undefined,
  bind: (value: string) => string,
  moment: MomentSql
): string {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) return `${expression} ${op} ${bind(instant)}`;
  const wide = new Date(op === "<" ? ms + 14 * HOUR_MS : ms - 12 * HOUR_MS).toISOString().slice(0, 19);
  const day = firstDayStartingAtOrAfter(ms, zone ?? "UTC");
  const limit = bind(op === "<" ? (day > wide ? day : wide) : day < wide ? day : wide);
  // Without its ending a full second sorts before "Z" and ".000Z", which name the same moment.
  const edge = new Date(ms).toISOString().replace(/\.000Z$/, "");
  const clock = `substr(${expression}, 11)`;
  return `${expression} ${op} ${limit} AND CASE
    WHEN length(${expression}) = 10 THEN ${expression} ${op} ${bind(day)}
    WHEN ${clock} LIKE '%+%' OR ${clock} LIKE '%-%'
      THEN COALESCE(${moment.stored(expression)} ${op} ${moment.given(bind(new Date(ms).toISOString()))}, ${expression} ${op} ${bind(edge)})
    ELSE ${expression} ${op} ${bind(edge)} END`;
}

/** SQLite reads only a capital "T", and an offset only with its colon: "+0530" becomes "+05:30". */
const sqliteMoment: MomentSql = {
  given: (value) => `julianday(${value})`,
  stored: (value) => `julianday(CASE WHEN substr(${value}, -5, 1) IN ('+', '-') THEN substr(upper(${value}), 1, length(${value}) - 2) || ':' || substr(${value}, -2) ELSE upper(${value}) END)`,
};
const postgresGiven = (value: string) => `(${value}::text)::timestamptz`;
const postgresMoment: MomentSql = { given: postgresGiven, stored: (value) => `(${value})::timestamptz` };
/** For a scope that holds a time PostgreSQL cannot read. */
const postgresCheckedMoment: MomentSql = {
  given: postgresGiven,
  stored: (value) => `CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN (${value})::timestamptz END`,
};

function appendSqlitePartitionPageLaterThan(
  whereParts: string[],
  binds: (string | number)[],
  semanticExpression: string,
  laterThan: PartitionPageInput["laterThan"],
  entersIndex: boolean
): void {
  if (!laterThan) {
    return;
  }
  // As above, for the one lower bound: the cursor is further on than this.
  whereParts.push(`${entersIndex ? "" : "+"}${semanticExpression} > ?`);
  binds.push(laterThan);
}

function appendSqlitePartitionPageCursor(
  whereParts: string[],
  binds: (string | number)[],
  semanticExpression: string,
  direction: PartitionPageDirection,
  afterPosition: PartitionPageInput["afterPosition"]
): void {
  const cursorValues = partitionPageCursorValues(afterPosition);
  if (!cursorValues) {
    return;
  }
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const seek = PARTITION_PAGE_DIRECTION_SQL[direction].seek;
  // The first comparison repeats what the second implies, but only it can enter the index at the cursor. Without it
  // every page reads the partition from its newest record again.
  whereParts.push(
    `${semanticExpression} ${seek}= ?`,
    `(${semanticExpression} ${seek} ? OR (${semanticExpression} = ? AND record_key ${seek} ?))`
  );
  binds.push(cursorValues[0], ...cursorValues);
}

/**
 * With named records the order is written so that no index has it: the database then finds the records by their key and
 * sorts them, and never walks the whole partition by date looking for a few of them.
 */
function partitionPageOrderSql(semanticExpression: string, input: PartitionPageInput): string {
  return input.recordKeys ? `(${semanticExpression} || '')` : semanticExpression;
}

function sqlitePartitionPageQuery(
  input: PartitionPageInput,
  person: PersonScope,
  browseStream: BrowseDeclaration | undefined
): {
  readonly sql: string;
  readonly binds: (string | number)[];
} {
  const { connectorId, stream, snapshotSeq, limit } = input;
  const direction = partitionPageDirection(input);
  const directionSql = PARTITION_PAGE_DIRECTION_SQL[direction];
  const semanticExpression = EXPLORE_PLACEMENT_SQL;
  const whereParts: string[] = ["connector_instance_id = ?", "stream = ?", "deleted = 0", "id <= ?", SQLITE_OWNER_TIMELINE_KIND, `${semanticExpression} IS NOT NULL`];
  const binds: (string | number)[] = [connectorId, stream, snapshotSeq];
  appendSqlitePerson(whereParts, binds, person);
  const cursorEntersIndex = direction === "desc" && partitionPageCursorValues(input.afterPosition) !== null;
  if (input.nowCeiling) {
    // SQLite enters an index by one upper bound. Leave that to the cursor when it is further back.
    const expr = cursorEntersIndex ? `+${semanticExpression}` : semanticExpression;
    whereParts.push(placementBound(expr, "<=", input.nowCeiling, input.timeZone, value => { binds.push(value); return "?"; }));
  }
  appendSqlitePartitionPageLaterThan(whereParts, binds, semanticExpression, input.laterThan, partitionPageCursorValues(input.afterPosition) === null);
  appendSqlitePartitionPageCursor(whereParts, binds, semanticExpression, direction, input.afterPosition);
  appendSqliteBrowsePredicate(whereParts, binds, browseStream?.stream, browseStream?.streams ?? []);
  // Named records come first in a CROSS JOIN, which SQLite never reorders: it looks each of them up by its key. As an
  // IN list it may walk the whole partition by date and test every record against the list.
  let source = "records";
  if (input.recordKeys) {
    source = "(SELECT value AS named_key FROM json_each(?)) AS named CROSS JOIN records";
    whereParts.push("record_key = named_key");
    binds.unshift(JSON.stringify(input.recordKeys));
  }
  binds.push(limit + 1);
  return {
    binds,
    sql: `
      SELECT connector_instance_id AS connectorId, connector_id AS connectorType,
             stream, record_key AS recordKey,
             record_json AS recordJson, emitted_at AS emittedAt,
             ${semanticExpression} AS semanticTime,
             semantic_time <> '' AS hasEventTime
      FROM ${source}
      WHERE ${whereParts.join(" AND ")}
      ORDER BY ${partitionPageOrderSql(semanticExpression, input)} ${directionSql.order}, record_key ${directionSql.order}
      LIMIT ?
    `,
  };
}

function sqliteFetchPartitionPage(input: PartitionPageInput, person: PersonScope, browseStream: BrowseDeclaration | undefined): PartitionPageResult {
  // REVIEWED-DYNAMIC: keyset WHERE clause varies by cursor presence and
  // snapshot anchor; all values are bound as parameters.
  const { limit } = input;
  // Scan direction over semantic time. "desc" (default) = newest-first browse;
  // "asc" = the order=oldest re-page (earliest past record first). The keyset
  // seek predicate and the ORDER BY both flip with the direction; the nowCeiling
  // upper-bound clamp is kept either way, so "asc" walks the PAST partition from
  // its floor up to the ceiling and never surfaces the future partition.
  // Order by declared event time or first-copy time; snapshot membership is still the ingest id.
  const { sql, binds } = sqlitePartitionPageQuery(input, person, browseStream);

  const rawRows: Array<{
    connectorId: string;
    connectorType: string;
    stream: string;
    recordKey: string;
    recordJson: string;
    emittedAt: string;
    hasEventTime: boolean | number;
    semanticTime: string;
  }> = [];
  for (const row of iterateDynamicSqlAcknowledged<{
    connectorId: string;
    connectorType: string;
    stream: string;
    recordKey: string;
    recordJson: string;
    emittedAt: string;
    hasEventTime: boolean | number;
    semanticTime: string;
  }>(sql, binds)) {
    rawRows.push(row);
    if (rawRows.length >= limit + 1) {
      break;
    }
  }

  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;

  const rows: PartitionRow[] = pageRows.map((r) => ({
    connectorId: r.connectorId,
    connectorType: r.connectorType,
    data: parseSqliteRecordJson(r.recordJson),
    emittedAt: r.emittedAt,
    placement: recordPlacement(r.semanticTime, Boolean(r.hasEventTime)),
    recordKey: r.recordKey,
    semanticTime: r.semanticTime,
    stream: r.stream,
  }));

  return { hasMore, rows };
}

type RecentBrowseManifest = { instance: string; manifest: unknown };
type FeedDeclaration = Parameters<typeof streamFeedRole>[0];

function browseDeclarationsJson(store: BrowseStore, mixed: boolean): string {
  return JSON.stringify([...store.streamsByInstance].flatMap(([instance, rawStreams]) => {
    const streams = rawStreams as FeedDeclaration[];
    return streams.flatMap((stream) => {
      const contentFields = declaredRecordContentFields(stream, streams);
      const mixedHidden = mixed && streamFeedRole(stream, streams) !== "row";
      return contentFields.length || mixedHidden
        ? [{ instance, stream: stream.name, content_fields: contentFields, mixed_hidden: mixedHidden }]
        : [];
    });
  }));
}

/** `countNewSinceSnapshot` counts up to this many; a result of cap + 1 means "more than 1,000". */
export const NEW_SINCE_SNAPSHOT_CAP = 1000;

function sqliteCountNewSinceSnapshot(input: CountNewSinceSnapshotInput, person: PersonScope, store: BrowseStore): number {
  // Snapshot membership is the ingest sequence, independent of emitted time.
  const whereParts = ["deleted = 0", "id > ?", SQLITE_OWNER_TIMELINE_KIND, `${EXPLORE_PLACEMENT_SQL} IS NOT NULL`];
  const binds: (string | number)[] = [input.snapshotSeq];
  appendSqliteScope(whereParts, binds, person, input);
  let join = "";
  if (store.enabled) {
    if (!store.listed) {
      // Only when the partitions were never listed on this request: one batch for the connections with newer records.
      const declarations = getDb().prepare(`
        WITH recent AS (
          SELECT DISTINCT records.connector_instance_id, instance.connector_id
          FROM records JOIN connector_instances AS instance USING (connector_instance_id)
          WHERE instance.owner_subject_id = ? AND records.id > ? AND records.deleted = 0
        )
        SELECT recent.connector_instance_id AS instance, registered.manifest
        FROM recent JOIN connectors AS registered ON registered.connector_id = recent.connector_id
      `).all(person.personId, input.snapshotSeq) as unknown as RecentBrowseManifest[];
      rememberManifests(store, declarations);
      store.listed = true;
    }
    binds.unshift(browseDeclarationsJson(store, !input.streams?.length));
    join = `LEFT JOIN (
      SELECT json_extract(value, '$.instance') AS instance, json_extract(value, '$.stream') AS declared_stream,
             json_extract(value, '$.content_fields') AS content_fields, json_extract(value, '$.mixed_hidden') AS hidden
      FROM json_each(?)
    ) AS declarations ON declarations.instance = records.connector_instance_id AND declarations.declared_stream = records.stream`;
    // A connection this request never listed has no declaration to judge it by: it is in neither the pages nor the count.
    whereParts.push(`records.connector_instance_id IN (SELECT value FROM json_each(?))`);
    binds.push(JSON.stringify([...store.streamsByInstance.keys()]));
    whereParts.push(`COALESCE(declarations.hidden, 0) = 0 AND
      (COALESCE(json_array_length(declarations.content_fields), 0) = 0 OR ${sqliteDeclaredContentSql("declarations")})`);
    binds.push(RECORD_TEXT_SPACE);
  }
  // Stops after one past the cap: the scan reads the id range and ends at the first 1,001 matches, so a large first
  // sync never makes the count slow. 1,001 means "more than 1,000".
  // SQLite would otherwise walk every record of the person's connections in an index to find the few newer ones, so it
  // is held to the id range. With a filter the newer records can be mostly another connection's; there it may choose.
  const range = input.connectionIds?.length || input.streams?.length ? "records" : "records NOT INDEXED";
  const sql = `SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM ${range} ${join} WHERE ${whereParts.join(" AND ")} LIMIT ${NEW_SINCE_SNAPSHOT_CAP + 1})`;
  for (const row of iterateDynamicSqlAcknowledged<{ cnt: number }>(sql, binds)) return row.cnt ?? 0;
  return 0;
}

// The separate FUTURE projection: records whose semantic time is strictly AFTER
// nowCeiling, FORWARD-chronological (soonest first), capped at `limit`, plus a TRUE
// COUNT of all such records. Snapshot-bound (id <= snapshotSeq). Probed PER-PARTITION
// (connector_instance_id + stream) so the partition-prefixed idx_records_placement_time
// index serves it — a single GLOBAL `semantic_time > now` query Seq-Scans the table
// (cost ~472K on the live 2.8M corpus). Per-partition heads are merged soonest-first
// and capped; per-partition counts are summed. Surfaces future-dated rows (e.g. YNAB
// future budget months) in a dedicated "Upcoming" section instead of above today.
function sqliteFetchUpcoming(input: UpcomingFetchInput, person: PersonScope, browseStream: TimelineBrowseStream): UpcomingFetchResult {
  // REVIEWED-DYNAMIC: all caller values are parameterized binds.
  const semExpr = EXPLORE_PLACEMENT_SQL;
  const computeTotal = input.computeTotal !== false;
  const afterByKey = upcomingAfterPositionMap(input.afterPositions);
  let total = 0;
  // Per-partition tagged fetches: each fetched row remembers its partition index so
  // the merge can compute correct per-partition resume positions after the global cap.
  const tagged: TaggedUpcomingRow[] = [];
  // Whether THIS partition returned more than `limit` of its own rows (the +1
  // sentinel) — i.e. it has more even before the global cap is considered.
  const partitionOverflow: boolean[] = [];

  input.partitions.forEach((partition, partitionIndex) => {
    const after = afterByKey.get(upcomingPartitionKey(partition.connectorId, partition.stream)) ?? null;
    const fetched = sqliteFetchUpcomingPartition(input, person, semExpr, computeTotal, partition, partitionIndex, after, browseStream(partition.connectorId, partition.stream));
    total += fetched.total;
    tagged.push(...fetched.tagged);
    partitionOverflow[partitionIndex] = fetched.overflow;
  });

  return finalizeUpcoming({
    input,
    partitionOverflow,
    tagged,
    total: computeTotal ? total : 0,
  });
}

/** A fetched upcoming row tagged with the partition index it came from. */
interface TaggedUpcomingRow {
  readonly partitionIndex: number;
  readonly row: PartitionRow;
}

interface SqliteUpcomingQuery {
  readonly binds: (string | number)[];
  readonly where: string;
}

interface UpcomingPartitionFetch {
  readonly overflow: boolean;
  readonly tagged: readonly TaggedUpcomingRow[];
  readonly total: number;
}

function sqliteUpcomingQuery(
  input: UpcomingFetchInput,
  semanticExpression: string,
  partition: ExploreTimelinePartition,
  after: UpcomingPartitionPosition | null,
  browseStream: BrowseDeclaration | undefined
): SqliteUpcomingQuery {
  const binds: (string | number)[] = [partition.connectorId, partition.stream, input.snapshotSeq];
  const future = placementBound(semanticExpression, ">", input.nowCeiling, input.timeZone, value => { binds.push(value); return "?"; });
  let where = `connector_instance_id = ? AND stream = ? AND deleted = 0 AND id <= ? AND ${future} AND ${SQLITE_OWNER_TIMELINE_KIND}`;
  if (after && after.lastSemanticTime !== null && after.lastRecordKey !== null) {
    where += ` AND (${semanticExpression} > ? OR (${semanticExpression} = ? AND record_key > ?))`;
    binds.push(after.lastSemanticTime, after.lastSemanticTime, after.lastRecordKey);
  }
  const clauses = [where];
  appendSqliteBrowsePredicate(clauses, binds, browseStream?.stream, browseStream?.streams ?? []);
  return { binds, where: clauses.join(" AND ") };
}

function sqliteCountUpcomingRows(query: SqliteUpcomingQuery, person: PersonScope): number {
  const personFilter = sqlitePersonConnectionFilter(person);
  for (const row of iterateDynamicSqlAcknowledged<{ n: number }>(
    `SELECT COUNT(*) AS n FROM records WHERE ${query.where} AND ${personFilter.sql}`,
    [...query.binds, ...personFilter.binds]
  )) {
    return Number(row.n) || 0;
  }
  return 0;
}

function sqliteFetchUpcomingTaggedRows(
  input: UpcomingFetchInput,
  person: PersonScope,
  semanticExpression: string,
  partitionIndex: number,
  query: SqliteUpcomingQuery
): { readonly tagged: readonly TaggedUpcomingRow[]; readonly overflow: boolean } {
  const personFilter = sqlitePersonConnectionFilter(person);
  const sql = `
    SELECT connector_instance_id AS connectorId, connector_id AS connectorType,
           stream, record_key AS recordKey,
           record_json AS recordJson, emitted_at AS emittedAt,
           ${semanticExpression} AS semanticTime,
           semantic_time <> '' AS hasEventTime
    FROM records
    WHERE ${query.where} AND ${personFilter.sql}
    ORDER BY ${semanticExpression} ASC, record_key ASC
    LIMIT ?
  `;
  const tagged: TaggedUpcomingRow[] = [];
  for (const row of iterateDynamicSqlAcknowledged<{
    connectorId: string;
    connectorType: string;
    stream: string;
    recordKey: string;
    recordJson: string;
    emittedAt: string;
    hasEventTime: boolean | number;
    semanticTime: string;
  }>(sql, [...query.binds, ...personFilter.binds, input.limit + 1])) {
    if (tagged.length >= input.limit) {
      return { overflow: true, tagged };
    }
    tagged.push({
      partitionIndex,
      row: {
        connectorId: row.connectorId,
        connectorType: row.connectorType,
        data: parseSqliteRecordJson(row.recordJson),
        emittedAt: row.emittedAt,
        placement: recordPlacement(row.semanticTime, Boolean(row.hasEventTime)),
        recordKey: row.recordKey,
        semanticTime: row.semanticTime,
        stream: row.stream,
      },
    });
  }
  return { overflow: false, tagged };
}

function sqliteFetchUpcomingPartition(
  input: UpcomingFetchInput,
  person: PersonScope,
  semanticExpression: string,
  computeTotal: boolean,
  partition: ExploreTimelinePartition,
  partitionIndex: number,
  after: UpcomingPartitionPosition | null,
  browseStream: BrowseDeclaration | undefined
): UpcomingPartitionFetch {
  const query = sqliteUpcomingQuery(input, semanticExpression, partition, after, browseStream);
  const total = computeTotal ? sqliteCountUpcomingRows(query, person) : 0;
  const { tagged, overflow } = sqliteFetchUpcomingTaggedRows(input, person, semanticExpression, partitionIndex, query);
  return { overflow, tagged, total };
}

/** Stable key for matching afterPositions to partitions: connector_instance_id + stream. */
function upcomingPartitionKey(connectorInstanceId: string, stream: string): string {
  return `${connectorInstanceId} ${stream}`;
}

function upcomingAfterPositionMap(
  afterPositions: UpcomingFetchInput["afterPositions"]
): Map<string, UpcomingPartitionPosition> {
  const map = new Map<string, UpcomingPartitionPosition>();
  if (!afterPositions) {
    return map;
  }
  for (const pos of afterPositions) {
    map.set(upcomingPartitionKey(pos.connectorId, pos.stream), pos);
  }
  return map;
}

/**
 * Merge the per-partition tagged rows soonest-first, cap to `limit`, and compute
 * the correct per-partition resume positions for the next upcoming cursor.
 *
 * A partition has MORE after this page when EITHER (a) it overflowed its own
 * limit+1 fetch, OR (b) some of its fetched rows fell AFTER the global cap (were
 * not emitted into the page). The resume position for a partition is the last of
 * ITS rows that WAS emitted into the page; a partition that contributed nothing to
 * the page keeps its incoming position (carried unchanged) so the next page
 * re-probes it from where it left off.
 */
/** Explicit context for {@link nextUpcomingPositionForPartition}, formerly closure captures. */
interface NextUpcomingPositionLookups {
  readonly afterByKey: Map<string, UpcomingPartitionPosition>;
  readonly cutByPartition: ReadonlySet<number>;
  readonly lastEmittedByPartition: Map<number, PartitionRow>;
  readonly partitionOverflow: readonly boolean[];
}

function partitionHasMoreUpcomingRows(partitionIndex: number, lookups: NextUpcomingPositionLookups): boolean {
  return (lookups.partitionOverflow[partitionIndex] ?? false) || lookups.cutByPartition.has(partitionIndex);
}

/**
 * Per-partition cursor policy: whether this partition appears in the next-page
 * cursor and at WHICH resume position. Returns null when the partition is
 * exhausted (omitted from the next cursor). Otherwise returns its resume
 * position — either the last row of ITS that was emitted into this page, or,
 * if it contributed nothing but still has rows (all after the cut), its
 * incoming position carried unchanged so the next page re-probes from there.
 */
function nextUpcomingPositionForPartition(
  partition: ExploreTimelinePartition,
  partitionIndex: number,
  lookups: NextUpcomingPositionLookups
): UpcomingPartitionPosition | null {
  const lastEmitted = lookups.lastEmittedByPartition.get(partitionIndex);
  if (!partitionHasMoreUpcomingRows(partitionIndex, lookups)) {
    return null; // exhausted: omit from the next cursor
  }
  if (lastEmitted) {
    return {
      connectorId: lastEmitted.connectorId,
      connectorType: lastEmitted.connectorType,
      lastRecordKey: lastEmitted.recordKey,
      lastSemanticTime: lastEmitted.semanticTime,
      stream: lastEmitted.stream,
    };
  }
  // Contributed nothing to this page but still has rows (all after the cut):
  // carry its incoming position unchanged so the next page re-probes from there.
  const incoming = lookups.afterByKey.get(upcomingPartitionKey(partition.connectorId, partition.stream));
  return {
    connectorId: partition.connectorId,
    connectorType: partition.connectorType,
    lastRecordKey: incoming?.lastRecordKey ?? null,
    lastSemanticTime: incoming?.lastSemanticTime ?? null,
    stream: partition.stream,
  };
}

/**
 * The soonest `limit` rows, taken one at a time from the first rows of the partitions. Rows of one partition keep the
 * order in which the database returned them: its order of record keys may differ from JavaScript's, and the next page
 * starts from it.
 */
function mergeUpcomingHeads(
  tagged: readonly TaggedUpcomingRow[],
  limit: number
): { readonly page: readonly TaggedUpcomingRow[]; readonly overflowTail: readonly TaggedUpcomingRow[] } {
  const queues = new Map<number, TaggedUpcomingRow[]>();
  for (const item of tagged) {
    const queue = queues.get(item.partitionIndex);
    if (queue) {
      queue.push(item);
    } else {
      queues.set(item.partitionIndex, [item]);
    }
  }
  const comesFirst = compareRowsForDirection("asc");
  const page: TaggedUpcomingRow[] = [];
  while (page.length < limit) {
    let next: TaggedUpcomingRow[] | null = null;
    for (const queue of queues.values()) {
      if (queue[0] && (next === null || comesFirst(queue[0].row, (next[0] as TaggedUpcomingRow).row) < 0)) {
        next = queue;
      }
    }
    if (next === null) {
      break;
    }
    page.push(next.shift() as TaggedUpcomingRow);
  }
  return { overflowTail: [...queues.values()].flat(), page };
}

function finalizeUpcoming(args: {
  input: UpcomingFetchInput;
  tagged: TaggedUpcomingRow[];
  partitionOverflow: readonly boolean[];
  total: number;
}): UpcomingFetchResult {
  const { input, tagged, partitionOverflow, total } = args;
  const { page, overflowTail } = mergeUpcomingHeads(tagged, input.limit);

  const afterByKey = upcomingAfterPositionMap(input.afterPositions);
  // Last emitted row per partition index (its resume position).
  const lastEmittedByPartition = new Map<number, PartitionRow>();
  for (const t of page) {
    lastEmittedByPartition.set(t.partitionIndex, t.row);
  }
  // Partitions that had at least one row fall after the global cap.
  const cutByPartition = new Set<number>();
  for (const t of overflowTail) {
    cutByPartition.add(t.partitionIndex);
  }

  const lookups: NextUpcomingPositionLookups = {
    afterByKey,
    cutByPartition,
    lastEmittedByPartition,
    partitionOverflow,
  };
  const nextPositions: UpcomingPartitionPosition[] = [];
  input.partitions.forEach((partition, partitionIndex) => {
    const pos = nextUpcomingPositionForPartition(partition, partitionIndex, lookups);
    if (pos) {
      nextPositions.push(pos);
    }
  });

  return {
    hasMore: nextPositions.length > 0,
    nextPositions,
    rows: page.map((t) => t.row),
    total,
  };
}

export function buildSqliteExploreTimelineDeps(scope: PersonScope, browseText = false): ExploreTimelineDependencies {
  const person = requirePersonScope(scope);
  const store = newBrowseStore(browseText);
  const browseStream = sqliteBrowseDeclarations(store, person);
  return {
    async projectParentFacts(entries, snapshotSeq) {
      const json = parentFactsJson(entries);
      if (json === "[]") return entries;
      const query = parentFactsQuery("sqlite", person, json, snapshotSeq);
      const parents = projectParentFacts(entries, [...iterateDynamicSqlAcknowledged(query.sql, query.params)]);
      return projectTimelineChildLines(parents, async (instance) => {
        const { sql, params } = browseManifestLookup(person, instance, "sqlite");
        return getDb().prepare(sql).get(...params)?.manifest;
      }, async (entry, child) => {
        const key = entry.record_key;
        return [...iterateDynamicSqlAcknowledged<ChildKeyRow>(scopedChildKeyRowsSql("sqlite", person), [
          entry.connector_instance_id, child.stream, key, key, snapshotSeq,
          jsonPathForTopLevelField(child.foreignKey), key, person.personId,
        ])];
      });
    },
    countNewSinceSnapshot(input) {
      return Promise.resolve(sqliteCountNewSinceSnapshot(input, person, store));
    },
    fetchPartitionPage(input) {
      return Promise.resolve(sqliteFetchPartitionPage(input, person, browseStream(input.connectorId, input.stream)));
    },
    fetchSnapshotAnchor() {
      return Promise.resolve(sqliteFetchSnapshotAnchor(person));
    },
    fetchUpcoming(input) {
      return Promise.resolve(sqliteFetchUpcoming(input, person, browseStream));
    },
    listPartitions(filter) {
      return Promise.resolve(sqliteListPartitions(person, filter, store));
    },
    loadCursorBlob(handle) {
      return Promise.resolve(sqliteLoadCursorBlob(handle));
    },
    saveCursorBlob(blob) {
      // Synchronous SQLite write wrapped to satisfy the Promise-typed dep.
      return Promise.resolve(sqliteSaveCursorBlob(blob));
    },
  };
}

// ---------------------------------------------------------------------------
// Postgres substrate
// ---------------------------------------------------------------------------

/**
 * Postgres implementation. The `records` table has columns:
 *   id BIGSERIAL PRIMARY KEY, connector_id, connector_instance_id, stream,
 *   record_key, record_json, emitted_at, deleted
 * (PG uses BOOLEAN not INTEGER for deleted.)
 *
 * Snapshot stability: uses MAX(id) (BIGSERIAL ingest sequence) as the snapshot
 * anchor, not MAX(emitted_at). Backfilled records with old emitted_at ingested
 * after the snapshot are excluded by id > snapshotSeq.
 *
 * Partition enumeration: NO LIMIT. All partitions must be enumerable.
 *
 * Keyset: (semantic_time DESC, record_key DESC), where semantic_time is
 * COALESCE(NULLIF(semantic_time, ''), first_copied_at); rows without either are
 * not in this timeline. Same ISO-8601 ordering guarantee holds for text columns
 * in Postgres when values are properly formatted. Membership stays anchored on
 * the ingest sequence (id <= snapshotSeq).
 */
async function postgresListPartitions(
  person: PersonScope,
  scope: ExploreTimelineScope | undefined,
  store: BrowseStore
): Promise<readonly ExploreTimelinePartition[]> {
  // No LIMIT: all (connector_instance_id, stream) pairs must be returned so
  // every record is reachable.
  //
  // A plain `SELECT DISTINCT ... WHERE deleted = FALSE` (no scope) has no
  // leading-indexed-column filter to seek on — every index on this table starts
  // with connector_instance_id/connector_id — so it forces a full parallel seq
  // scan (proven live: ~600ms over 4.29M rows for 153 distinct partitions).
  // A LOOSE INDEX SCAN (a standard Postgres pattern for DISTINCT-over-a-prefix
  // when no native skip-scan exists) walks only the O(distinct pairs) index
  // entries instead: seed with the first live row in (connector_instance_id,
  // stream) order, then repeatedly seek the next row strictly greater than the
  // current pair via `idx_pg_records_stream_cursor`. Proven live: ~2-18ms, same
  // result set (verified byte-identical against the plain DISTINCT across
  // unscoped/scoped/mixed/empty/deleted-only/special-character cases).
  //
  // `connector_id` is taken from the SAME row as the winning (connector_instance_id,
  // stream) pair rather than aggregated separately: a stream belongs to exactly one
  // connector_id per instance (verified: zero (instance, stream) pairs have more
  // than one distinct connector_id on live data), so this is not a new invariant,
  // just reading a column that was already functionally determined.
  //
  // Only what the index can seek by goes inside the walk: `deleted` and the named
  // connections. The person and every other scope rule are checked on the pairs the
  // walk found. Inside the walk they would be tested row by row, so one unwanted
  // kind of 100,000 records would be read in full to reach the kind after it.
  //
  // Named connections are walked side by side, each from its own first kind. A list
  // of them next to the pair comparison would make every step start at the first
  // named connection again and read the index up to where the walk stood.
  //
  // `t AS records` lets the scope predicate name the same columns as elsewhere.
  const scopeParts: string[] = [];
  const params: (string | number | readonly string[])[] = [];
  appendPostgresScope(scopeParts, params, person, scope);
  let named = "";
  let first = "TRUE";
  let next = "(connector_instance_id, stream) > (t.connector_instance_id, t.stream)";
  if (scope?.connectionIds?.length) {
    params.push(scope.connectionIds);
    named = `(SELECT DISTINCT unnest($${params.length}::text[]) AS id) AS named, `;
    first = "connector_instance_id = named.id";
    next = "connector_instance_id = t.connector_instance_id AND stream > t.stream";
  }
  const partitions = `SELECT connector_instance_id AS "connectorId", connector_id AS "connectorType", stream
     FROM t AS records
     WHERE connector_instance_id IS NOT NULL AND ${scopeParts.join(" AND ")} AND ${POSTGRES_OWNER_TIMELINE_KIND}`;
  const recursive = `WITH RECURSIVE t AS (
       SELECT kind.connector_instance_id, kind.connector_id, kind.stream
       FROM ${named}LATERAL (
         SELECT connector_instance_id, connector_id, stream FROM records
         WHERE deleted = FALSE AND ${first}
         ORDER BY connector_instance_id, stream, deleted
         LIMIT 1
       ) kind
       UNION ALL
       SELECT nxt.connector_instance_id, nxt.connector_id, nxt.stream
       FROM t, LATERAL (
         SELECT connector_instance_id, connector_id, stream FROM records
         WHERE deleted = FALSE AND ${next}
         ORDER BY connector_instance_id, stream, deleted
         LIMIT 1
       ) nxt
       WHERE t.connector_instance_id IS NOT NULL
     )`;
  // With browse on, the same statement also returns the manifest of each listed connection, once.
  const sql = store.enabled
    ? `${recursive}, parts AS (${partitions})
       SELECT 'p' AS kind, "connectorId", "connectorType", stream, NULL::jsonb AS manifest FROM parts
       UNION ALL
       SELECT 'm', instance.connector_instance_id, NULL, NULL, registered.manifest
       FROM connector_instances AS instance JOIN connectors AS registered ON registered.connector_id = instance.connector_id
       WHERE instance.connector_instance_id IN (SELECT "connectorId" FROM parts)`
    : `${recursive} ${partitions}`;
  const result = await postgresQuery<{ kind?: string; connectorId: string; connectorType: string; stream: string; manifest?: unknown }>(sql, params);
  if (store.enabled) {
    rememberManifests(store, result.rows.filter((row) => row.kind === "m").map((row) => ({ instance: row.connectorId, manifest: row.manifest })));
    store.listed = true;
  }
  return result.rows
    .filter((row) => row.kind !== "m")
    .map((r) => ({ connectorId: r.connectorId, connectorType: r.connectorType, stream: r.stream }));
}

async function postgresFetchSnapshotAnchor(person: PersonScope): Promise<{ snapshotSeq: number } | null> {
  // MAX(id) gives the monotonic ingest sequence for snapshot stability — the
  // ONLY value this returns; snapshot_at is the operation's captured wall clock
  // (see CompositeCursorPayload doc), never a record aggregate. A single-column
  // MAX(id) with no companion aggregate lets Postgres use its built-in MIN/MAX
  // index optimization (backward records_pkey scan, stops at the first live
  // row) instead of a full scan: proven live, 0.16ms vs the ~560-600ms a
  // combined MAX(id)/MAX(emitted_at) aggregate previously forced.
  // The person filter is an uncorrelated hashed subplan, so the backward scan
  // still stops at the first row that passes it.
  const whereParts = ["deleted = FALSE"];
  const params: (string | number | readonly string[])[] = [];
  appendPostgresPerson(whereParts, params, person);
  const result = await postgresQuery(`SELECT MAX(id) AS "maxSeq" FROM records WHERE ${whereParts.join(" AND ")}`, params);
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const row = result.rows[0];
  if (!row || row.maxSeq === null || row.maxSeq === undefined) {
    return null;
  }
  return { snapshotSeq: Number(row.maxSeq) };
}

function postgresPartitionPageCursorClause(
  params: (string | number | readonly string[])[],
  semanticExpression: string,
  direction: PartitionPageDirection,
  afterPosition: PartitionPageInput["afterPosition"]
): string {
  const cursorValues = partitionPageCursorValues(afterPosition);
  if (!cursorValues) {
    return "";
  }
  params.push(cursorValues[0], cursorValues[2]);
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const seek = PARTITION_PAGE_DIRECTION_SQL[direction].seek;
  // One comparison of the pair, which the date index holds in this order, so a page starts at the cursor. Written with an
  // OR, the database reads on from the newest record, or collects a small partition whole and sorts it.
  return `AND (${semanticExpression}, record_key) ${seek} ($${params.length - 1}, $${params.length})`;
}

async function postgresFetchPartitionPage(input: PartitionPageInput, person: PersonScope, browseStream: BrowseDeclaration | undefined): Promise<PartitionPageResult> {
  const { connectorId, stream, snapshotSeq, afterPosition, limit, nowCeiling } = input;
  // Scan direction over semantic time. "desc" (default) = newest-first; "asc" =
  // the order=oldest re-page. The keyset seek predicate and ORDER BY flip with
  // it; the nowCeiling clamp is kept either way (asc walks the PAST partition
  // floor→ceiling, never the future partition).
  const direction = partitionPageDirection(input);

  // Order by declared event time or first-copy time; snapshot membership is still the ingest id.
  const mode = input.placementMode ?? (await postgresPlacementMode());
  const semExpr = placementSqlFor(mode);

  // Snapshot stability via ingest sequence: id <= snapshotSeq excludes rows
  // ingested after the snapshot, including backfilled rows with old emitted_at.
  const params: (string | number | readonly string[])[] = [connectorId, stream, snapshotSeq];
  const personFilter = postgresPersonConnectionFilter(person, params.length + 1);
  params.push(personFilter.param);

  // Clamp the MAIN feed to <= now: future-dated records are surfaced separately
  // (fetchUpcoming) so they never dominate the newest-first feed above today.
  const nowClause = nowCeiling
    ? "AND " + placementBound(semExpr, "<=", nowCeiling, input.timeZone, value => `$${params.push(value)}`)
    : "";
  const cursorClause = postgresPartitionPageCursorClause(params, semExpr, direction, afterPosition);

  const browseClauses: string[] = [];
  appendPostgresBrowsePredicate(browseClauses, params, browseStream?.stream, browseStream?.streams ?? []);
  if (input.laterThan) {
    params.push(input.laterThan);
    browseClauses.push(`${semExpr} > $${params.length}`);
  }
  if (input.recordKeys) {
    params.push(input.recordKeys);
    browseClauses.push(`record_key = ANY($${params.length}::text[])`);
  }
  let wordColumn = "";
  if (input.wordIndex) {
    params.push(input.wordIndex.fields, input.wordIndex.query);
    // Looked up by key for each row of the page. As an EXISTS, the database collects every match of the words first.
    wordColumn = `, COALESCE((
              SELECT bool_or(lsi.document @@ $${params.length}::tsquery) FROM lexical_search_index lsi
               WHERE lsi.connector_instance_id = $1 AND lsi.stream = $2 AND lsi.record_key = records.record_key
                 AND lsi.field = ANY($${params.length - 1}::text[])
            ), FALSE) AS "inWordIndex"`;
  }
  params.push(limit + 1);

  const orderDir = PARTITION_PAGE_DIRECTION_SQL[direction].order;
  const result = await postgresQuery(
    `SELECT connector_instance_id AS "connectorId", connector_id AS "connectorType",
            stream, record_key AS "recordKey", record_json AS "recordJson",
            emitted_at AS "emittedAt", ${semExpr} AS "semanticTime",
            semantic_time <> '' AS "hasEventTime"${wordColumn}
     FROM records
     WHERE connector_instance_id = $1
       AND stream = $2
       AND deleted = FALSE
       AND id <= $3
       AND ${semExpr} IS NOT NULL
       AND ${POSTGRES_OWNER_TIMELINE_KIND}
       AND ${personFilter.sql}
       ${nowClause}
       ${cursorClause}
       ${browseClauses.length ? `AND ${browseClauses.join(" AND ")}` : ""}
     ORDER BY ${partitionPageOrderSql(semExpr, input)} ${orderDir}, record_key ${orderDir}
     LIMIT $${params.length}`,
    params
  );

  const rawRows = result.rows as Array<{
    connectorId: string;
    connectorType: string;
    stream: string;
    recordKey: string;
    recordJson: unknown;
    emittedAt: string;
    hasEventTime: boolean | number;
    inWordIndex?: boolean;
    semanticTime: string;
  }>;
  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;

  const rows: PartitionRow[] = pageRows.map((r) => ({
    connectorId: r.connectorId,
    connectorType: r.connectorType,
    data: parsePostgresRecordJson(r.recordJson),
    emittedAt: r.emittedAt,
    ...(r.inWordIndex !== undefined && { inWordIndex: r.inWordIndex }),
    placement: recordPlacement(r.semanticTime, Boolean(r.hasEventTime), mode === "emitted" ? "saved" : "added"),
    recordKey: r.recordKey,
    semanticTime: r.semanticTime,
    stream: r.stream,
  }));

  return { hasMore, rows };
}

async function postgresCountNewSinceSnapshot(input: CountNewSinceSnapshotInput, person: PersonScope, store: BrowseStore): Promise<number> {
  const whereParts = ["deleted = FALSE", "id > $1", POSTGRES_OWNER_TIMELINE_KIND, `${await postgresPlacementSql(input.placementMode)} IS NOT NULL`];
  const params: (string | number | readonly string[])[] = [input.snapshotSeq];
  appendPostgresScope(whereParts, params, person, input);
  let join = "";
  if (store.enabled) {
    if (!store.listed) {
      // Only when the partitions were never listed on this request: one batch for the connections with newer records.
      const { rows } = await postgresQuery<RecentBrowseManifest>(`
        WITH recent AS (
          SELECT DISTINCT records.connector_instance_id, instance.connector_id
          FROM records JOIN connector_instances AS instance USING (connector_instance_id)
          WHERE instance.owner_subject_id = $1 AND records.id > $2 AND records.deleted = FALSE
        )
        SELECT recent.connector_instance_id AS instance, registered.manifest
        FROM recent JOIN connectors AS registered ON registered.connector_id = recent.connector_id
      `, [person.personId, input.snapshotSeq]);
      rememberManifests(store, rows);
      store.listed = true;
    }
    const declarationsParam = params.push(browseDeclarationsJson(store, !input.streams?.length));
    // The joined declaration's stream has its own column name: the owner-kind clause aliases a function `kind`, and
    // the scope clauses use an unqualified `stream`.
    join = `LEFT JOIN (SELECT d.instance, d.stream AS declared_stream, d.content_fields, d.mixed_hidden
      FROM jsonb_to_recordset($${declarationsParam}::jsonb)
        AS d(instance text, stream text, content_fields jsonb, mixed_hidden boolean)) AS declarations
      ON declarations.instance = records.connector_instance_id AND declarations.declared_stream = records.stream`;
    // A connection this request never listed has no declaration to judge it by: it is in neither the pages nor the count.
    const knownParam = params.push([...store.streamsByInstance.keys()]);
    whereParts.push(`records.connector_instance_id = ANY($${knownParam}::text[])`);
    const spaceParam = params.push(RECORD_TEXT_SPACE);
    whereParts.push(`NOT COALESCE(declarations.mixed_hidden, FALSE) AND
      (COALESCE(jsonb_array_length(declarations.content_fields), 0) = 0 OR ${postgresDeclaredContentSql("declarations", 0, spaceParam)})`);
  }
  // Stops after one past the cap, as the SQLite count does.
  const result = await postgresQuery(
    `SELECT COUNT(*)::bigint AS cnt FROM (SELECT 1 FROM records ${join} WHERE ${whereParts.join(" AND ")} LIMIT ${NEW_SINCE_SNAPSHOT_CAP + 1}) AS s`,
    params
  );
  return Number(result.rows[0]?.cnt ?? 0);
}

// Empirically calibrated, not copied by precedent: measured once on a
// 153-partition database at caps 1/4/6/8 under concurrent representative
// run_history writes. One-off measurement; no evidence file is kept in the repo.
// Serial (1) was 47ms p50 with no writer-admission regression either; 4 already
// cuts that to ~15ms with the same zero-regression profile, and further cap
// increases (6, 8) bought under 6ms more at no measured benefit — Upcoming is not
// the tail's bottleneck (the snapshot-anchor query dominates at ~560-600ms), so
// there is no case for holding more pool headroom than 4 buys back.
export const POSTGRES_UPCOMING_PARTITION_CONCURRENCY = 4;

// The separate FUTURE projection (Postgres): records with semantic time > nowCeiling,
// soonest-first, capped, plus a TRUE COUNT. Snapshot-bound. Probed PER-PARTITION so
// the partition-prefixed idx_pg_records_placement_time index serves it (a global query
// Seq-Scans, cost ~472K live). Per-partition heads merged soonest-first; counts summed.
// Outer partition reads are bounded by POSTGRES_UPCOMING_PARTITION_CONCURRENCY (8) to
// prevent connection pool saturation while turning O(partitions) serial roundtrips
// into bounded concurrent batches.
async function postgresFetchUpcoming(
  input: UpcomingFetchInput,
  person: PersonScope,
  options: { readonly onInFlightChange?: (inFlight: number) => void } = {},
  browseStream: AsyncTimelineBrowseStream = () => Promise.resolve(undefined)
): Promise<UpcomingFetchResult> {
  const mode = input.placementMode ?? (await postgresPlacementMode());
  const semExpr = placementSqlFor(mode);
  const computeTotal = input.computeTotal !== false;
  const afterByKey = upcomingAfterPositionMap(input.afterPositions);

  const partitionResults = await mapWithConcurrency(
    input.partitions,
    POSTGRES_UPCOMING_PARTITION_CONCURRENCY,
    async (partition, partitionIndex) => {
      const after = afterByKey.get(upcomingPartitionKey(partition.connectorId, partition.stream)) ?? null;
      return postgresFetchUpcomingPartition(input, person, semExpr, computeTotal, partition, partitionIndex, after, await browseStream(partition.connectorId, partition.stream));
    },
    options
  );

  let total = 0;
  const tagged: TaggedUpcomingRow[] = [];
  const partitionOverflow: boolean[] = [];

  for (const [partitionIndex, fetched] of partitionResults.entries()) {
    total += fetched.total;
    tagged.push(...fetched.tagged);
    partitionOverflow[partitionIndex] = fetched.overflow;
  }

  return finalizeUpcoming({
    input,
    partitionOverflow,
    tagged,
    total: computeTotal ? total : 0,
  });
}

interface PostgresUpcomingQuery {
  readonly params: (string | number | readonly string[])[];
  readonly where: string;
}

function postgresUpcomingQuery(
  input: UpcomingFetchInput,
  semanticExpression: string,
  partition: ExploreTimelinePartition,
  after: UpcomingPartitionPosition | null,
  browseStream: BrowseDeclaration | undefined
): PostgresUpcomingQuery {
  const params: (string | number | readonly string[])[] = [partition.connectorId, partition.stream, input.snapshotSeq];
  const future = placementBound(semanticExpression, ">", input.nowCeiling, input.timeZone, value => `$${params.push(value)}`);
  let where = `connector_instance_id = $1 AND stream = $2 AND deleted = FALSE AND id <= $3 AND ${future} AND ${POSTGRES_OWNER_TIMELINE_KIND}`;
  if (after && after.lastSemanticTime !== null && after.lastRecordKey !== null) {
    params.push(after.lastSemanticTime, after.lastRecordKey);
    where += ` AND (${semanticExpression}, record_key) > ($${params.length - 1}, $${params.length})`;
  }
  const clauses = [where];
  appendPostgresBrowsePredicate(clauses, params, browseStream?.stream, browseStream?.streams ?? []);
  return { params, where: clauses.join(" AND ") };
}

async function postgresCountUpcomingRows(query: PostgresUpcomingQuery, person: PersonScope): Promise<number> {
  const personFilter = postgresPersonConnectionFilter(person, query.params.length + 1);
  const result = await postgresQuery(`SELECT COUNT(*)::bigint AS n FROM records WHERE ${query.where} AND ${personFilter.sql}`, [
    ...query.params,
    personFilter.param,
  ]);
  return Number(result.rows[0]?.n ?? 0);
}

async function postgresFetchUpcomingTaggedRows(
  input: UpcomingFetchInput,
  person: PersonScope,
  semanticExpression: string,
  partitionIndex: number,
  query: PostgresUpcomingQuery
): Promise<{ readonly tagged: readonly TaggedUpcomingRow[]; readonly overflow: boolean }> {
  const personFilter = postgresPersonConnectionFilter(person, query.params.length + 1);
  const limitPlaceholder = `$${query.params.length + 2}`;
  const result = await postgresQuery(
    `SELECT connector_instance_id AS "connectorId", connector_id AS "connectorType",
            stream, record_key AS "recordKey", record_json AS "recordJson",
            emitted_at AS "emittedAt", ${semanticExpression} AS "semanticTime",
            semantic_time <> '' AS "hasEventTime"
     FROM records
     WHERE ${query.where} AND ${personFilter.sql}
     ORDER BY ${semanticExpression} ASC, record_key ASC
     LIMIT ${limitPlaceholder}`,
    [...query.params, personFilter.param, input.limit + 1]
  );
  const tagged: TaggedUpcomingRow[] = [];
  for (const row of result.rows as Array<{
    connectorId: string;
    connectorType: string;
    stream: string;
    recordKey: string;
    recordJson: unknown;
    emittedAt: string;
    hasEventTime: boolean | number;
    semanticTime: string;
  }>) {
    if (tagged.length >= input.limit) {
      return { overflow: true, tagged };
    }
    tagged.push({
      partitionIndex,
      row: {
        connectorId: row.connectorId,
        connectorType: row.connectorType,
        data: parsePostgresRecordJson(row.recordJson),
        emittedAt: row.emittedAt,
        placement: recordPlacement(row.semanticTime, Boolean(row.hasEventTime),
          semanticExpression === EXPLORE_PLACEMENT_FALLBACK_SQL ? "saved" : "added"),
        recordKey: row.recordKey,
        semanticTime: row.semanticTime,
        stream: row.stream,
      },
    });
  }
  return { overflow: false, tagged };
}

async function postgresFetchUpcomingPartition(
  input: UpcomingFetchInput,
  person: PersonScope,
  semanticExpression: string,
  computeTotal: boolean,
  partition: ExploreTimelinePartition,
  partitionIndex: number,
  after: UpcomingPartitionPosition | null,
  browseStream: BrowseDeclaration | undefined
): Promise<UpcomingPartitionFetch> {
  const query = postgresUpcomingQuery(input, semanticExpression, partition, after, browseStream);
  const total = computeTotal ? await postgresCountUpcomingRows(query, person) : 0;
  const { tagged, overflow } = await postgresFetchUpcomingTaggedRows(
    input,
    person,
    semanticExpression,
    partitionIndex,
    query
  );
  return { overflow, tagged, total };
}

export function buildPostgresExploreTimelineDeps(scope: PersonScope, browseText = false): ExploreTimelineDependencies {
  const person = requirePersonScope(scope);
  const store = newBrowseStore(browseText);
  const browseStream = postgresBrowseDeclarations(store, person);
  return {
    async projectParentFacts(entries, snapshotSeq) {
      const json = parentFactsJson(entries);
      if (json === "[]") return entries;
      const query = parentFactsQuery("postgres", person, json, snapshotSeq);
      const rows = await postgresQuery(query.sql, query.params);
      const parents = projectParentFacts(entries, rows.rows);
      if (!await postgresChildKeyReady({ query: postgresQuery } as unknown as RelationKeyIndexSession)) return parents;
      return projectTimelineChildLines(parents, async (instance) => {
        const { sql, params } = browseManifestLookup(person, instance, "postgres");
        return (await postgresQuery(sql, params)).rows[0]?.manifest;
      }, async (entry, child) => (await postgresQuery<ChildKeyRow>(scopedChildKeyRowsSql("postgres", person), [
        entry.connector_instance_id, child.stream, entry.record_key, snapshotSeq, child.foreignKey, person.personId,
      ])).rows);
    },
    countNewSinceSnapshot: (input) => postgresCountNewSinceSnapshot(input, person, store),
    fetchPartitionPage: async (input) => postgresFetchPartitionPage(input, person, await browseStream(input.connectorId, input.stream)),
    fetchSnapshotAnchor: () => postgresFetchSnapshotAnchor(person),
    fetchUpcoming: (input, options) => postgresFetchUpcoming(input, person, options, browseStream),
    listPartitions: (filter) => postgresListPartitions(person, filter, store),
    loadCursorBlob: postgresLoadCursorBlob,
    placementMode: postgresPlacementMode,
    saveCursorBlob: postgresSaveCursorBlob,
  };
}

// ---------------------------------------------------------------------------
// Explore bucket aggregate substrate
// ---------------------------------------------------------------------------

function parseBucketRow(row: {
  firstMs?: string | number | null;
  lastMs?: string | number | null;
  bucketStart: string | null;
  count: number | string | null;
  extentStart: string | null;
  extentEnd: string | null;
  extentCount: number | string | null;
  granularity: string;
}): ExploreRecordBucketSparseRow {
  return {
    ...(row.firstMs != null && { firstMs: Number(row.firstMs) }),
    ...(row.lastMs != null && { lastMs: Number(row.lastMs) }),
    bucketStart: row.bucketStart,
    count: Number(row.count ?? 0),
    extentCount: Number(row.extentCount ?? 0),
    extentEnd: row.extentEnd,
    extentStart: row.extentStart,
    granularity: row.granularity as ExploreRecordBucketGranularity,
  };
}

const connectionsWithZoneBucket = new WeakSet<object>();

function ensureZoneBucketFunction(): void {
  const db = getDb();
  if (connectionsWithZoneBucket.has(db)) return;
  const bucketStart = orderedBucketStarts();
  const days = new Map<string, number>();
  db.function("pdpp_placement_ms", { deterministic: true }, (value: unknown, zone: unknown) => {
    if (typeof value !== "string") return null;
    const key = value.length === 10 ? `${zone}|${value}` : null;
    if (key && days.has(key)) return days.get(key)!;
    const ms = parseStoredPlacementMs(value, String(zone));
    if (!Number.isFinite(ms)) return null;
    if (key) {
      if (days.size >= 4096) days.clear();
      days.set(key, ms);
    }
    return ms;
  });
  db.function("pdpp_zone_bucket", { deterministic: true }, (ms: unknown, unit: unknown, zone: unknown) =>
    typeof ms === "number" ? bucketStart(ms, unit as ExploreRecordBucketGranularity, String(zone)) : null
  );
  connectionsWithZoneBucket.add(db);
}

function sqliteGranularityExpression(input: ExploreRecordBucketQueryInput): string {
  if (input.granularity !== "auto") {
    return `'${input.granularity}'`;
  }
  const monthSpan = `((CAST(strftime('%Y', last_ms / 1000.0, 'unixepoch') AS INTEGER) - CAST(strftime('%Y', first_ms / 1000.0, 'unixepoch') AS INTEGER)) * 12 + (CAST(strftime('%m', last_ms / 1000.0, 'unixepoch') AS INTEGER) - CAST(strftime('%m', first_ms / 1000.0, 'unixepoch') AS INTEGER)) + 1)`;
  return `CASE
    WHEN total = 0 THEN 'day'
    WHEN (((last_ms - first_ms) / 86400000.0) * 24) + 1 <= 60 THEN 'hour'
    WHEN ((last_ms - first_ms) / 86400000.0) + 1 <= 60 THEN 'day'
    WHEN (((last_ms - first_ms) / 86400000.0) / 7) + 1 <= 60 THEN 'week'
    WHEN ${monthSpan} <= 60 THEN 'month'
    WHEN (${monthSpan} / 3) + 1 <= 60 THEN 'quarter'
    ELSE 'year'
  END`;
}

/**
 * The most undated records `rs.explore.record_buckets` counts. A count of this + 1 means "more than this". The count
 * stops after one past the cap, and the partial index on records without a placement
 * (`idx_records_placement_missing`, `idx_pg_records_placement_missing`) holds only those rows, so the read never
 * walks the large table however many dated records there are.
 */
export const UNDATED_COUNT_CAP = 1000;

interface SqliteBucketScope {
  /** `WITH` body for the hidden local-device pairs, without a trailing comma; empty when the read is not pair-scoped. */
  readonly hiddenPairs: string;
  readonly hiddenBinds: (string | number)[];
  readonly whereParts: string[];
  readonly scopeBinds: (string | number)[];
}

function sqliteBucketScope(input: ExploreRecordBucketQueryInput, person: PersonScope): SqliteBucketScope {
  const scopedPairs = Boolean(input.connectionIds?.length && input.streams?.length);
  const hiddenPairs = scopedPairs ? `hidden_pairs AS MATERIALIZED (
    SELECT source.connector_instance_id, candidate.value AS stream
    FROM connector_instances AS source
    JOIN connectors AS registered ON registered.connector_id = source.connector_id
    CROSS JOIN json_each(?) AS candidate
    WHERE source.connector_instance_id IN (SELECT value FROM json_each(?))
      AND source.source_kind = 'local_device'
      AND NOT EXISTS (SELECT 1 FROM json_each(registered.manifest, '$.streams') AS kind
        WHERE json_extract(kind.value, '$.name') = candidate.value)
  )` : "";
  const visibility = scopedPairs
    ? "(connector_instance_id, stream) NOT IN (SELECT connector_instance_id, stream FROM hidden_pairs)"
    : SQLITE_OWNER_TIMELINE_KIND;
  const whereParts = ["deleted = 0", visibility];
  const scopeBinds: (string | number)[] = [];
  appendSqliteScope(whereParts, scopeBinds, person, input);
  return {
    hiddenBinds: scopedPairs ? [JSON.stringify(input.streams), JSON.stringify(input.connectionIds)] : [],
    hiddenPairs,
    scopeBinds,
    whereParts,
  };
}

/** The bounded undated count: at most `UNDATED_COUNT_CAP + 1` rows are counted. Exported so a test can read its plan. */
export function sqliteUndatedCountQuery(
  input: ExploreRecordBucketQueryInput,
  person: PersonScope
): { readonly sql: string; readonly binds: (string | number)[] } {
  const scope = sqliteBucketScope(input, person);
  const where = [...scope.whereParts, `${EXPLORE_PLACEMENT_SQL} IS NULL`].join(" AND ");
  return {
    binds: [...scope.hiddenBinds, ...scope.scopeBinds],
    sql: `${scope.hiddenPairs ? `WITH ${scope.hiddenPairs} ` : ""}SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM records WHERE ${where} LIMIT ${UNDATED_COUNT_CAP + 1})`,
  };
}

function sqliteCountUndated(input: ExploreRecordBucketQueryInput, person: PersonScope): number {
  const query = sqliteUndatedCountQuery(input, person);
  // REVIEWED-DYNAMIC: fixed SQL fragments only; caller values are bound.
  for (const row of iterateDynamicSqlAcknowledged<{ cnt: number }>(query.sql, query.binds)) return Number(row.cnt ?? 0);
  return 0;
}

function sqliteFetchExploreBucketRows(
  input: ExploreRecordBucketQueryInput,
  person: PersonScope
): readonly ExploreRecordBucketSparseRow[] {
  const semExpr = EXPLORE_PLACEMENT_SQL;
  const scope = sqliteBucketScope(input, person);
  const hiddenPairs = scope.hiddenPairs ? `${scope.hiddenPairs},` : "";
  // A record with no placement is in no bucket; it is counted apart, and bounded, by `sqliteCountUndated`.
  const whereParts = [...scope.whereParts, `${semExpr} IS NOT NULL`];
  const binds: (string | number)[] = [...scope.hiddenBinds, input.timeZone, ...scope.scopeBinds];
  const bind = (value: string) => { binds.push(value); return "?"; };
  whereParts.push(rangeEdge(semExpr, "<", input.until, input.timeZone, bind, sqliteMoment));
  if (input.since) whereParts.push(rangeEdge(semExpr, ">=", input.since, input.timeZone, bind, sqliteMoment));

  ensureZoneBucketFunction();
  // Group first. A quarter whose extremes have different keys (e.g. Monrovia
  // before 1972) is counted from its own rows in the same snapshot. Offset
  // from year 0001 so integer division floors pre-1970 instants too.
  const quarter = "CAST((ms + 62135596800000) / 900000 AS INTEGER)";
  binds.push(input.timeZone);
  const sql = `
    WITH ${hiddenPairs} scoped AS MATERIALIZED (
      SELECT ${semExpr} AS semantic_time, pdpp_placement_ms(${semExpr}, ?) AS ms
      FROM records
      WHERE ${whereParts.join(" AND ")}
    ),
    extent AS (
      SELECT MIN(semantic_time) AS extent_start, MAX(semantic_time) AS extent_end, COUNT(*) AS total,
             MIN(ms) AS first_ms, MAX(ms) AS last_ms FROM scoped
    ),
    resolved AS (
      SELECT *, ${sqliteGranularityExpression(input)} AS granularity, ? AS zone FROM extent
    ),
    quarters AS (
      SELECT ${quarter} AS slot, MIN(ms) AS lo, MAX(ms) AS hi, COUNT(*) AS n
      FROM scoped GROUP BY slot ORDER BY slot
    ),
    classified AS MATERIALIZED (
      SELECT slot, n, pdpp_zone_bucket(lo, granularity, zone) AS first_key,
                      pdpp_zone_bucket(hi, granularity, zone) AS last_key
      FROM quarters CROSS JOIN resolved
    ),
    parts AS (
      SELECT first_key AS bucket_start, n FROM classified WHERE first_key IS last_key
      UNION ALL
      SELECT pdpp_zone_bucket(ms, granularity, zone), 1 FROM scoped CROSS JOIN resolved
      WHERE EXISTS (SELECT 1 FROM classified WHERE first_key IS NOT last_key)
        AND ${quarter} IN (SELECT slot FROM classified WHERE first_key IS NOT last_key)
    ),
    bucketed AS (
      SELECT bucket_start, SUM(n) AS count FROM parts GROUP BY bucket_start
    )
    SELECT bucketed.bucket_start AS bucketStart, COALESCE(bucketed.count, 0) AS count,
      resolved.first_ms AS firstMs, resolved.last_ms AS lastMs,
      resolved.extent_start AS extentStart, resolved.extent_end AS extentEnd,
      resolved.total AS extentCount, resolved.granularity AS granularity
    FROM resolved LEFT JOIN bucketed ON 1=1 ORDER BY bucketed.bucket_start ASC
  `;

  // REVIEWED-DYNAMIC: fixed SQL fragments only; caller values are bound above.
  const rows = Array.from(
    iterateDynamicSqlAcknowledged<{
      bucketStart: string | null;
      count: number | null;
      extentStart: string | null;
      extentEnd: string | null;
      extentCount: number | null;
      granularity: string;
    }>(sql, binds),
    parseBucketRow
  );
  const undatedCount = sqliteCountUndated(input, person);
  return rows.map((row) => ({ ...row, undatedCount }));
}

function postgresBucketStartExpression(granularityExpr: string, semanticExpr: string, timeZoneExpr: string): string {
  // Group calendar units by local date. PostgreSQL would pick the later
  // midnight in a fold. Resolve the first midnight once per returned bar.
  const unit = (name: string) => `date_trunc('${name}', ${semanticExpr} AT TIME ZONE ${timeZoneExpr})`;
  // An hour is cut on the instant, not on the wall clock: the wall hour that repeats when the clocks go back is
  // two buckets. The minutes and seconds past the local hour are taken off the instant itself.
  const local = `(${semanticExpr} AT TIME ZONE ${timeZoneExpr})`;
  const hourStart = `(${semanticExpr}) - (${local} - date_trunc('hour', ${local}))`;
  return `CASE ${granularityExpr}
    WHEN 'hour' THEN (${hourStart}) AT TIME ZONE 'UTC'
    WHEN 'day' THEN ${unit("day")}
    WHEN 'week' THEN ${unit("week")}
    WHEN 'month' THEN ${unit("month")}
    WHEN 'quarter' THEN ${unit("quarter")}
    ELSE ${unit("year")}
  END`;
}

function postgresGranularityExpression(
  input: ExploreRecordBucketQueryInput,
  params: (string | number | readonly string[])[]
): string {
  if (input.granularity !== "auto") {
    params.push(input.granularity);
    return `$${params.length}::text`;
  }
  const monthSpan = `((date_part('year', extent_end_ts) - date_part('year', extent_start_ts)) * 12 + (date_part('month', extent_end_ts) - date_part('month', extent_start_ts)) + 1)`;
  return `CASE
    WHEN total = 0 THEN 'day'
    WHEN (extract(epoch FROM (extent_end_ts - extent_start_ts)) / 3600) + 1 <= 60 THEN 'hour'
    WHEN (extract(epoch FROM (extent_end_ts - extent_start_ts)) / 86400) + 1 <= 60 THEN 'day'
    WHEN (extract(epoch FROM (extent_end_ts - extent_start_ts)) / 604800) + 1 <= 60 THEN 'week'
    WHEN ${monthSpan} <= 60 THEN 'month'
    WHEN (${monthSpan} / 3) + 1 <= 60 THEN 'quarter'
    ELSE 'year'
  END`;
}

interface PostgresBucketScope {
  /** `WITH` body for the hidden local-device pairs, without a trailing comma; empty when the read is not pair-scoped. */
  readonly hiddenPairs: string;
  readonly whereParts: string[];
  readonly params: (string | number | readonly string[])[];
}

function postgresBucketScope(input: ExploreRecordBucketQueryInput, person: PersonScope): PostgresBucketScope {
  const scopedPairs = Boolean(input.connectionIds?.length && input.streams?.length);
  const params: (string | number | readonly string[])[] = [];
  let hiddenPairs = "";
  let visibility = POSTGRES_OWNER_TIMELINE_KIND;
  if (scopedPairs && input.connectionIds && input.streams) {
    params.push(input.connectionIds, input.streams);
    hiddenPairs = `hidden_pairs AS MATERIALIZED (
      SELECT source.connector_instance_id, candidate.stream
      FROM connector_instances AS source
      JOIN connectors AS registered ON registered.connector_id = source.connector_id
      CROSS JOIN unnest($2::text[]) AS candidate(stream)
      WHERE source.connector_instance_id = ANY($1::text[])
        AND source.source_kind = 'local_device'
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(registered.manifest->'streams') AS kind
          WHERE kind->>'name' = candidate.stream)
    )`;
    visibility = "(connector_instance_id, stream) NOT IN (SELECT connector_instance_id, stream FROM hidden_pairs)";
  }
  const whereParts = ["deleted = FALSE", visibility];
  appendPostgresScope(whereParts, params, person, input);
  return { hiddenPairs, params, whereParts };
}

/**
 * The bounded undated count: at most `UNDATED_COUNT_CAP + 1` rows are counted. Exported so a test can read its plan.
 *
 * Expected plan shape: a `Limit` over an Index Only Scan (or Index Scan) on the partial index
 * `idx_pg_records_placement_missing`, whose predicate is `deleted = FALSE AND placement IS NULL`. The index holds only
 * the live undated rows, so the scan ends at the first `UNDATED_COUNT_CAP + 1` of them. No Seq Scan on `records`.
 */
export function postgresUndatedCountQuery(
  input: ExploreRecordBucketQueryInput,
  person: PersonScope
): { readonly sql: string; readonly params: (string | number | readonly string[])[] } {
  const scope = postgresBucketScope(input, person);
  const where = [...scope.whereParts, `${EXPLORE_PLACEMENT_SQL} IS NULL`].join(" AND ");
  return {
    params: scope.params,
    sql: `${scope.hiddenPairs ? `WITH ${scope.hiddenPairs} ` : ""}SELECT COUNT(*)::bigint AS cnt FROM (SELECT 1 FROM records WHERE ${where} LIMIT ${UNDATED_COUNT_CAP + 1}) AS s`,
  };
}

async function postgresCountUndated(input: ExploreRecordBucketQueryInput, person: PersonScope): Promise<number> {
  const query = postgresUndatedCountQuery(input, person);
  const result = await postgresQuery<{ cnt: string | number }>(query.sql, query.params);
  return Number(result.rows[0]?.cnt ?? 0);
}

async function postgresFetchExploreBucketRows(
  input: ExploreRecordBucketQueryInput,
  person: PersonScope,
  validateDates = false
): Promise<readonly ExploreRecordBucketSparseRow[]> {
  const semText = await postgresPlacementSql();
  const scope = postgresBucketScope(input, person);
  const hiddenPairs = scope.hiddenPairs ? `${scope.hiddenPairs},` : "";
  const { params } = scope;
  // A record with no placement is in no bucket; it is counted apart, and bounded, by `postgresCountUndated`.
  const whereParts = [...scope.whereParts, `${semText} IS NOT NULL`];
  const bind = (value: string) => `$${params.push(value)}`;
  const moment = validateDates ? postgresCheckedMoment : postgresMoment;
  whereParts.push(rangeEdge(semText, "<", input.until, input.timeZone, bind, moment));
  if (input.since) whereParts.push(rangeEdge(semText, ">=", input.since, input.timeZone, bind, moment));
  const granularityExpr = postgresGranularityExpression(input, params);
  // PostgreSQL reads numeric text zones with the POSIX sign. An interval is east-positive, like Intl.
  const zone = /^[+-]/.test(input.timeZone) ? `${bind(input.timeZone)}::interval` : `${bind(input.timeZone)}::text`;
  // A normal UTC instant needs just the original cast. A bare clock uses
  // UTC even if the database session has a different time zone.
  const semTs = `CASE
      WHEN right(${semText}, 1) IN ('Z', 'z') THEN (${semText})::timestamptz
      WHEN length(${semText}) = 10 THEN (${semText})::date::timestamp AT TIME ZONE ${zone}
      WHEN strpos(substring(${semText} from 11), '+') > 0 OR strpos(substring(${semText} from 11), '-') > 0
        THEN (${semText})::timestamptz
      ELSE (${semText})::timestamp AT TIME ZONE 'UTC' END`;
  const bucketExpr = postgresBucketStartExpression("resolved.granularity", "scoped.semantic_ts", zone);
  const placement = validateDates
    ? `CASE WHEN pg_input_is_valid(${semText}, 'timestamp with time zone') THEN ${semTs} END`
    : semTs;
  const sql = `
    WITH ${hiddenPairs} scoped AS (
      SELECT ${semText} AS semantic_time, ${placement} AS semantic_ts
      FROM records
      WHERE ${whereParts.join(" AND ")}
    ),
    extent AS (
      SELECT
        MIN(semantic_time) AS extent_start,
        MAX(semantic_time) AS extent_end,
        MIN(semantic_ts) AS extent_start_ts,
        MAX(semantic_ts) AS extent_end_ts,
        COUNT(semantic_time)::bigint AS total
      FROM scoped
    ),
    resolved AS (
      SELECT extent_start, extent_end, extent_start_ts, extent_end_ts, total, ${granularityExpr} AS granularity
      FROM extent
    ),
    bucketed AS (
      SELECT ${bucketExpr} AS bucket_start, COUNT(*)::bigint AS count
      FROM scoped CROSS JOIN resolved
      WHERE scoped.semantic_time IS NOT NULL
      GROUP BY bucket_start
    )
    SELECT
      to_char(bucketed.bucket_start, CASE WHEN resolved.granularity = 'hour'
        THEN 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"' ELSE 'YYYY-MM-DD' END) AS "bucketStart",
      COALESCE(bucketed.count, 0)::bigint AS "count",
      extract(epoch FROM resolved.extent_start_ts) * 1000 AS "firstMs",
      extract(epoch FROM resolved.extent_end_ts) * 1000 AS "lastMs",
      resolved.extent_start AS "extentStart",
      resolved.extent_end AS "extentEnd",
      resolved.total AS "extentCount",
      resolved.granularity AS "granularity"
    FROM resolved
    LEFT JOIN bucketed ON TRUE
    ORDER BY bucketed.bucket_start ASC
  `;
  let result;
  try {
    result = await postgresQuery(sql, params);
  } catch (error) {
    // Retry the same person's scope once if a damaged time needs validation.
    if (validateDates || !(error instanceof Error && "code" in error && ["22007", "22008", "22009", "22023"].includes(String(error.code)))) {
      throw error;
    }
    return postgresFetchExploreBucketRows(input, person, true);
  }
  // The count is cheap only through its partial index. That index is built after the service starts listening, and
  // the statement stops after cap + 1 matches, not after cap + 1 rows examined. Until the index is valid the buckets
  // are returned without the count (null: not known yet) instead of making the interactive read wait on a table scan.
  const countable = semText === EXPLORE_PLACEMENT_SQL && (await isPostgresReadIndexValid(PLACEMENT_MISSING_INDEX_NAME));
  const undatedCount = countable ? await postgresCountUndated(input, person) : null;
  return result.rows.map((raw) => {
    const row = parseBucketRow(raw as Parameters<typeof parseBucketRow>[0]);
    const day = row.bucketStart;
    const bucketStart = day && row.granularity !== "hour"
      ? new Date(startOfZoneDayMs(day, input.timeZone)).toISOString()
      : day;
    return { ...row, bucketStart, undatedCount };
  });
}

export function buildSqliteExploreRecordBucketsDeps(scope: PersonScope): ExploreRecordBucketsDependencies {
  const person = requirePersonScope(scope);
  return {
    fetchBucketRows: (input) => sqliteFetchExploreBucketRows(input, person),
  };
}

export function buildPostgresExploreRecordBucketsDeps(scope: PersonScope): ExploreRecordBucketsDependencies {
  const person = requirePersonScope(scope);
  return {
    fetchBucketRows: (input) => postgresFetchExploreBucketRows(input, person),
  };
}

/** The bucket reads for one person, on the active storage backend. */
export function buildExploreRecordBucketsDeps(scope: PersonScope): ExploreRecordBucketsDependencies {
  if (isPostgresStorageBackend()) {
    return buildPostgresExploreRecordBucketsDeps(scope);
  }
  return buildSqliteExploreRecordBucketsDeps(scope);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Build the explore timeline dependency implementation for the active
 * storage backend (Postgres or SQLite). Every read is limited to `scope`'s
 * person.
 */
export function buildExploreTimelineDeps(scope: PersonScope, browseText = false): ExploreTimelineDependencies {
  if (isPostgresStorageBackend()) {
    return buildPostgresExploreTimelineDeps(scope, browseText);
  }
  return buildSqliteExploreTimelineDeps(scope, browseText);
}
