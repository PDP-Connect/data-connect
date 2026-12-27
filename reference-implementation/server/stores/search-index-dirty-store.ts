// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scope-keyed (connector_instance_id, stream) dirty flag for lexical +
 * semantic derived index maintenance -- NEVER per-record, matching every
 * other dirty flag in this codebase (retained_size_stream,
 * connector_summary_evidence.dirty).
 *
 * `markSearchIndexDirtySqlite`/`markSearchIndexDirtyPostgres` are called
 * from INSIDE the same durable write transaction as the record mutation
 * that caused it (ingestSqliteRecord/postgresIngestRecord), because unlike
 * the best-effort post-commit connector-summary marker, a missed mark here
 * has no independent future re-trigger if this exact scope never receives
 * another write -- the same-transaction write is required, not optional.
 *
 * A dirty=1 row is a HINT to re-check, not proof of drift: the passes
 * themselves (search.ts's backfillLexicalStream, search-semantic.ts's
 * updateSemanticIndexForStream, both no-ops when nothing changed since their
 * saved position) remain the source of truth.
 * `clearSearchIndexDirty` is called only after both checks report in-sync
 * for that scope.
 */

import { allowUnboundedReadAcknowledged, exec, getOne, iterate, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { withConnectorInstanceControlPlaneWrite } from "../connector-instance-write-coordinator.ts";
import type { SystemScope } from "../person-scope.ts";
import type { PostgresTransactionClient } from "../postgres-storage.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";
import { assertCurrentStorageGeneration } from "../storage-generation.ts";

interface SqlClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}

export interface SearchIndexScopeKey {
  readonly connectorInstanceId: string;
  readonly stream: string;
}

export interface DirtySearchIndexScope extends SearchIndexScopeKey {
  readonly connectorId: string;
  /** A non-ingest mark requires exact verification before this revision clears. */
  readonly needsFullCheck: boolean;
  /** Queue-ordering/diagnostics ONLY -- not a CAS token. See `revision`. */
  readonly markedAt: string;
  /**
   * Monotonic per-scope generation, incremented atomically by every
   * mark-dirty write. This — NOT `markedAt` — is the CAS token
   * `clearSearchIndexDirty` checks: two durable marks issued within the
   * same millisecond receive an identical ISO `markedAt` string (no
   * guaranteed sub-millisecond monotonicity across writers/backends), so a
   * `markedAt`-only CAS can pass even though a write re-dirtied the scope
   * after a reconcile round read it. `revision` cannot collide this way —
   * it only ever increases by exactly 1 per mark.
   */
  readonly revision: number;
  /**
   * The words were proven right at this revision; the meanings may still be to do. Equal to `revision`: nothing was
   * marked since, so a later try leaves the words alone and does not read the whole list again.
   */
  readonly wordsCheckedRevision?: number | null;
}

/** Call from inside the SAME SQLite `writeTransaction` as the record mutation. */
export function markSearchIndexDirtySqlite(
  key: SearchIndexScopeKey & { readonly connectorId: string },
  nowIso: string,
  needsFullCheck = true
): void {
  exec(referenceQueries.searchIndexDirtyMarkDirty, [
    key.connectorInstanceId,
    key.connectorId,
    key.stream,
    nowIso,
    Number(needsFullCheck),
    Number(!needsFullCheck),
  ]);
}

/** Call from inside the SAME `withPostgresTransaction` client as the record mutation. */
export async function markSearchIndexDirtyPostgres(
  client: SqlClient,
  key: SearchIndexScopeKey & { readonly connectorId: string },
  nowIso: string,
  needsFullCheck = true
): Promise<void> {
  // revision increments ATOMICALLY in this same statement (fresh row: 1;
  // existing row: current + 1) — see mark-dirty.sql's identical SQLite
  // shape and this file's DirtySearchIndexScope doc comment for why this,
  // not marked_at, is the reconcile clear's CAS token.
  await client.query(
    `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, operator_parked, needs_full_check, marks_since_full_check)
     VALUES ($1, $2, $3, 1, $4, 1, 0, $5::integer, 1 - $5::integer)
     ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
       connector_id = excluded.connector_id,
       dirty = 1,
       needs_full_check = GREATEST(search_index_dirty.needs_full_check, excluded.needs_full_check),
       marks_since_full_check = CASE WHEN excluded.needs_full_check <> 0
         THEN 0 ELSE search_index_dirty.marks_since_full_check + 1 END,
       marked_at = excluded.marked_at,
       attempts = CASE WHEN search_index_dirty.operator_parked = 0 THEN 0 ELSE search_index_dirty.attempts END,
       next_attempt_at = CASE WHEN search_index_dirty.operator_parked = 0 THEN NULL ELSE search_index_dirty.next_attempt_at END,
       revision = search_index_dirty.revision + 1`,
    [key.connectorInstanceId, key.connectorId, key.stream, nowIso, Number(needsFullCheck)]
  );
}

/**
 * Clears the flag after a reconcile proves this scope's lexical+semantic
 * index was in sync AS OF `expectedRevision` (the `revision` value read
 * when the reconcile round listed this scope, from
 * `DirtySearchIndexScope.revision`). CAS'd on `revision`, NOT `marked_at`
 * (see that field's doc comment for why a timestamp-based CAS is unsound —
 * two marks within the same millisecond collide on `marked_at` but never
 * on `revision`). Returns `false` (no-op, scope stays dirty) when
 * `revision` has since advanced — a concurrent write re-dirtied the scope
 * after this round's read, so the fresh mark must survive, not be silently
 * discarded; `true` when the clear actually applied.
 */
export async function clearSearchIndexDirty(
  key: SearchIndexScopeKey,
  expectedRevision: number,
  nowIso: string,
  client?: PostgresTransactionClient
): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    const query = client ? client.query.bind(client) : postgresQuery;
    const result = await query(
      `UPDATE search_index_dirty
       SET dirty = 0, needs_full_check = 0, reconciled_at = $4, last_error = NULL, attempts = 0, next_attempt_at = NULL
       WHERE connector_instance_id = $1 AND stream = $2 AND revision = $3
         AND dirty <> 0 AND operator_parked = 0`,
      [key.connectorInstanceId, key.stream, expectedRevision, nowIso]
    );
    return (result.rowCount ?? 0) > 0;
  }
  return clearSearchIndexDirtySync(key, expectedRevision, nowIso);
}

/** SQLite completion gate can share its caller's manifest publication transaction. */
export function clearSearchIndexDirtySync(key: SearchIndexScopeKey, expectedRevision: number, nowIso: string): boolean {
  const result = exec(referenceQueries.searchIndexDirtyClear, [
    nowIso,
    key.connectorInstanceId,
    key.stream,
    expectedRevision,
  ]);
  return result.changes > 0;
}

/** Remembers that the words of this scope were proven right at `revision`. Does nothing when a newer mark came meanwhile. */
export async function recordSearchIndexWordsChecked(
  _scope: SystemScope,
  key: SearchIndexScopeKey,
  revision: number
): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      "UPDATE search_index_dirty SET words_checked_revision = $3 WHERE connector_instance_id = $1 AND stream = $2 AND revision = $3",
      [key.connectorInstanceId, key.stream, revision]
    );
    return;
  }
  exec(referenceQueries.searchIndexDirtyRecordWordsChecked, [revision, key.connectorInstanceId, key.stream, revision]);
}

/**
 * Call from inside the SAME SQLite transaction that deletes a whole list, which raises no mark. Its words go after that
 * transaction; if that fails, an open mark must still repair it. PostgreSQL deletes the words in the same transaction.
 */
export function forgetSearchIndexWordsCheckedSqlite(_scope: SystemScope, key: SearchIndexScopeKey): void {
  exec(referenceQueries.searchIndexDirtyForgetWordsChecked, [key.connectorInstanceId, key.stream]);
}

// Starvation-avoidance backoff schedule (I5/review): each successive
// failure pushes next_attempt_at further out, reaching a 24-hour bound for
// persistent failures. New changed automatic input resets this state; explicit
// parks survive changed ingest. The flag is never NULL: boot reclassifies an old
// delay as automatic (nothing could park a scope before the flag existed).
// Values are whole seconds (never sub-second) because SQLite's relative
// date modifiers ('+N seconds') only support whole-second granularity --
// the SAME schedule is baked into both queries/search/index-dirty/
// record-failure.sql (SQLite CASE ladder) and the Postgres CASE expression
// below; if this schedule ever changes, both must change together (there
// is no single source of truth across the SQL/JS boundary, since LAND
// review finding #1 requires the whole increment+backoff computation to
// happen in ONE atomic statement per backend, which rules out computing
// the delay in JS and passing it as a parameter).
//
// The short head (<=10 min) keeps a transient blip cheap. A scope that keeps
// failing past it is NOT transient (prod: 64k attempts at a 600s cap kept
// rewriting the lexical index forever), so the tail climbs to 30m, 1h, 6h and
// finally 24h; `rearmSearchIndexDirtyScope` is the explicit recovery lever and a
// success (`clearSearchIndexDirty`) resets the streak.
const BACKOFF_SCHEDULE_SECONDS = [0, 5, 15, 30, 60, 120, 300, 600, 1800, 3600, 21_600, 86_400];

// Postgres CASE expression mirroring record-failure.sql's SQLite ladder
// exactly, keyed on the POST-increment attempts value. to_char(...) forces
// the exact toISOString() shape (YYYY-MM-DDTHH:MM:SS.mmmZ) rather than
// Postgres's own ::text cast shape (space-separated, +00 offset), which
// would otherwise silently break the lexicographic next_attempt_at <= ?
// comparisons in list-dirty's eligibility filter against app-generated
// ISO strings elsewhere in this table.
const POSTGRES_BACKOFF_CASE = (() => {
  const whens = BACKOFF_SCHEDULE_SECONDS.slice(1, -1)
    .map((seconds, index) => `WHEN attempts + 1 = ${index + 1} THEN ${seconds}`)
    .join("\n      ");
  const last = BACKOFF_SCHEDULE_SECONDS.at(-1);
  return `CASE
      WHEN attempts + 1 <= 0 THEN 0
      ${whens}
      ELSE ${last}
    END`;
})();

/**
 * Records a reconcile failure for this scope: dirty stays 1, structured
 * evidence for observability (I6), and attempts/next_attempt_at advance
 * atomically (LAND review finding #1: previously two separate statements,
 * so a crash between them could leave attempts incremented but backoff not
 * yet applied) so a repeatedly-failing scope backs off instead of
 * permanently occupying the oldest-first queue's front slot (see
 * listDirtySearchIndexScopes).
 */
export async function recordSearchIndexDirtyFailure(
  key: SearchIndexScopeKey,
  expectedRevision: number,
  error: string
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `UPDATE search_index_dirty
       SET last_error = $3,
           attempts = attempts + 1,
           next_attempt_at = GREATEST(next_attempt_at, to_char(
             ($4::timestamptz + ${POSTGRES_BACKOFF_CASE} * interval '1 second') AT TIME ZONE 'UTC',
             'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
           ))
       WHERE connector_instance_id = $1 AND stream = $2 AND revision = $5
         AND dirty <> 0 AND operator_parked = 0`,
      [key.connectorInstanceId, key.stream, error, nowIso, expectedRevision]
    );
    return (result.rowCount ?? 0) > 0;
  }
  const result = exec(referenceQueries.searchIndexDirtyRecordFailure, [
    error,
    nowIso,
    key.connectorInstanceId,
    key.stream,
    expectedRevision,
  ]);
  return result.changes > 0;
}

/** Exact persisted reason for a configured model that cannot yet load. */
export const SEMANTIC_MODEL_UNAVAILABLE_ERROR =
  "semantic_fields is declared for this stream but the configured model cannot load; semantic sync is unproven, dirty flag retained";

/** Exact persisted reason while search by meaning is off for the whole server. */
export const SEMANTIC_BACKEND_ABSENT_ERROR =
  "semantic_fields is declared for this stream but no semantic backend is currently configured; semantic sync is unproven, dirty flag retained";

/** On a readiness edge, release only automatic pauses caused by a missing model or by search by meaning being off.
 * Advance the revision to fence stale failures, while carrying forward the
 * proof of words for this same revision. No new content mark was made.
 */
export async function rearmUnavailableSemanticModelScopes(_scope: SystemScope, generation: number): Promise<number> {
  assertCurrentStorageGeneration(generation);
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      `UPDATE search_index_dirty
       SET attempts = 0, next_attempt_at = NULL, last_error = NULL,
           words_checked_revision = CASE WHEN words_checked_revision = revision THEN revision + 1 ELSE words_checked_revision END,
           revision = revision + 1
       WHERE dirty <> 0 AND operator_parked = 0 AND next_attempt_at IS NOT NULL AND last_error IN ($1, $2)`,
      [SEMANTIC_MODEL_UNAVAILABLE_ERROR, SEMANTIC_BACKEND_ABSENT_ERROR]
    );
    return result.rowCount ?? 0;
  }
  return exec(referenceQueries.searchIndexDirtyRearmSemanticModel, [
    SEMANTIC_MODEL_UNAVAILABLE_ERROR,
    SEMANTIC_BACKEND_ABSENT_ERROR,
  ]).changes;
}

/**
 * Diagnostic-only failure message for write-path (non-reconcile) index
 * maintenance failures. Touches `last_error` only: attempts/backoff belong to
 * reconcile attempts, which are fenced on the dirty `revision`. The write path
 * has no revision for its mark, so it must not advance retry state. A scope
 * with nothing dirty, or one the operator parked, keeps its message.
 */
export async function recordSearchIndexDirtyEvidence(key: SearchIndexScopeKey, error: string): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      "UPDATE search_index_dirty SET last_error = $3 WHERE connector_instance_id = $1 AND stream = $2 AND dirty <> 0 AND operator_parked = 0",
      [key.connectorInstanceId, key.stream, error]
    );
    return;
  }
  exec(referenceQueries.searchIndexDirtyRecordEvidence, [error, key.connectorInstanceId, key.stream]);
}

/**
 * Explicit recovery lever for a scope sitting in long backoff or an operator
 * park: makes it eligible on the next round and resets the failure streak.
 * Preserves `dirty` and advances `revision`, fencing old in-flight results
 * that would otherwise be able to reinstate the pre-rearm failure delay.
 *
 * The internal owner-session action is mounted at
 * `/_ref/connections/:id/search-index/:stream/{park,rearm}`; its route validates
 * ownership and the connector's declared stream first.
 */
export async function rearmSearchIndexDirtyScope(key: SearchIndexScopeKey): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      "UPDATE search_index_dirty SET attempts = 0, next_attempt_at = NULL, operator_parked = 0, revision = revision + 1, marks_since_full_check = marks_since_full_check + 1 WHERE connector_instance_id = $1 AND stream = $2 AND dirty <> 0",
      [key.connectorInstanceId, key.stream]
    );
    return (result.rowCount ?? 0) > 0;
  }
  return exec(referenceQueries.searchIndexDirtyRearm, [key.connectorInstanceId, key.stream]).changes > 0;
}

export async function parkSearchIndexDirtyScope(key: SearchIndexScopeKey): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery(
      "UPDATE search_index_dirty SET operator_parked = 1, revision = revision + 1, marks_since_full_check = marks_since_full_check + 1 WHERE connector_instance_id = $1 AND stream = $2 AND dirty <> 0",
      [key.connectorInstanceId, key.stream]
    );
    return (result.rowCount ?? 0) > 0;
  }
  return exec(referenceQueries.searchIndexDirtyPark, [key.connectorInstanceId, key.stream]).changes > 0;
}

export async function isSearchIndexScopeDirty(key: SearchIndexScopeKey): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ dirty: number }>(
      "SELECT dirty FROM search_index_dirty WHERE connector_instance_id = $1 AND stream = $2",
      [key.connectorInstanceId, key.stream]
    );
    return Boolean(result.rows[0]?.dirty);
  }
  const row = getOne<{ dirty: number }>(referenceQueries.searchIndexDirtyGetByScope, [
    key.connectorInstanceId,
    key.stream,
  ]);
  return Boolean(row?.dirty);
}

/**
 * SQLite: may this scope's index lack something? An ingest mark alone does not
 * say so (the write also wrote its index rows); a queued exact check, a failed
 * index write or a failed repair does, unless words were proved at this same
 * revision and only meanings are still pending. PostgreSQL asks the same in
 * `postgresLexicalStreamGaps`.
 */
export function isSearchIndexScopeUnproven(key: SearchIndexScopeKey): boolean {
  const row = getOne<{ unproven: number }>(referenceQueries.searchIndexDirtyGetByScope, [
    key.connectorInstanceId,
    key.stream,
  ]);
  return Boolean(row?.unproven);
}

/**
 * Oldest-first page of currently-dirty AND currently-eligible scopes,
 * bounded by `limit`. "Eligible" excludes a scope still serving out its
 * post-failure backoff (next_attempt_at in the future) -- without this
 * exclusion, a scope that fails every reconcile attempt would occupy the
 * front of this oldest-first ordering forever (failure never advances
 * marked_at), permanently starving every healthy scope behind it out of
 * every page. Re-queried fresh every sweep round.
 */
export async function listDirtySearchIndexScopes(
  limit: number,
  filter: { readonly connectorId?: string; readonly connectorInstanceId?: string } = {}
): Promise<DirtySearchIndexScope[]> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{
      connector_id: string;
      connector_instance_id: string;
      marked_at: string;
      revision: string | number;
      needs_full_check: number;
      words_checked_revision: string | number | null;
      stream: string;
    }>(
      `SELECT connector_instance_id, connector_id, stream, marked_at, revision, needs_full_check, words_checked_revision
       FROM search_index_dirty
       WHERE dirty <> 0
         AND operator_parked = 0
         AND (next_attempt_at IS NULL OR next_attempt_at <= $2)
         AND ($3::text IS NULL OR connector_id = $3)
         AND ($4::text IS NULL OR connector_instance_id = $4)
       ORDER BY CASE WHEN words_checked_revision = revision AND ROW_NUMBER() OVER (
           PARTITION BY words_checked_revision = revision ORDER BY marked_at, connector_instance_id, stream
         ) > 1 THEN 1 ELSE 0 END, marked_at ASC, connector_instance_id ASC, stream ASC
       LIMIT $1`,
      [limit, new Date().toISOString(), filter.connectorId ?? null, filter.connectorInstanceId ?? null]
    );
    return result.rows.map((row) => ({
      connectorId: row.connector_id,
      connectorInstanceId: row.connector_instance_id,
      markedAt: row.marked_at,
      needsFullCheck: Boolean(row.needs_full_check),
      revision: Number(row.revision),
      stream: row.stream,
      wordsCheckedRevision: row.words_checked_revision === null ? null : Number(row.words_checked_revision),
    }));
  }
  const scopes: DirtySearchIndexScope[] = [];
  for (const row of iterate<{
    connector_id: string;
    connector_instance_id: string;
    marked_at: string;
    revision: number;
    needs_full_check: number;
    words_checked_revision: number | null;
    stream: string;
  }>(referenceQueries.searchIndexDirtyListDirty, [new Date().toISOString()])) {
    if (filter.connectorId !== undefined && row.connector_id !== filter.connectorId) {
      continue;
    }
    if (filter.connectorInstanceId !== undefined && row.connector_instance_id !== filter.connectorInstanceId) {
      continue;
    }
    scopes.push({
      connectorId: row.connector_id,
      connectorInstanceId: row.connector_instance_id,
      markedAt: row.marked_at,
      needsFullCheck: Boolean(row.needs_full_check),
      revision: Number(row.revision),
      stream: row.stream,
      wordsCheckedRevision: row.words_checked_revision === null ? null : Number(row.words_checked_revision),
    });
    if (scopes.length >= limit) {
      break;
    }
  }
  return scopes;
}

/**
 * A dirty scope that has failed this many times in a row is blocked for the
 * owner's purposes: the backoff ladder is past its quick retries (0s, 5s,
 * 15s), so "search is behind" is no longer a blip.
 */
export const SEARCH_INDEX_BLOCKED_AFTER_FAILURES = 3;

/** One connector's dirty scopes ("groups"): how many wait, fail repeatedly, or are parked. */
export interface SearchIndexBacklogRow {
  readonly connectorId: string;
  readonly dirtyGroups: number;
  readonly failedGroups: number;
  /** Raw stored message of the most recently retried failed (not parked) group. Never show it; map it to a category. */
  readonly lastError: string | null;
  /** Retry time (ISO) of that group: when it last failed, give or take its backoff. */
  readonly lastErrorAt: string | null;
  readonly parkedGroups: number;
}

/**
 * Per connector with dirty scopes: waiting, failed (this many failures in a
 * row, not parked) and parked groups, plus the message of the most recently
 * retried failed one. Ordered by connector id. Read-only; feeds the search
 * status on the deployment page. `wordsOnly` leaves out scopes whose words are
 * proven and that wait only for search by meaning.
 */
export async function listSearchIndexBacklog({ wordsOnly = false }: { wordsOnly?: boolean } = {}): Promise<SearchIndexBacklogRow[]> {
  type Row = {
    connector_id: string;
    dirty_groups: string | number;
    failed_groups: string | number | null;
    last_error: string | null;
    last_error_at: string | null;
    parked_groups: string | number | null;
  };
  let rows: readonly Row[];
  if (isPostgresStorageBackend()) {
    // Same statement as queries/search/index-dirty/backlog-by-connector.sql, with $1 for the threshold and $2 for the words-only flag.
    const result = await postgresQuery<Row>(
      `SELECT d.connector_id AS connector_id,
              COUNT(*) AS dirty_groups,
              SUM(CASE WHEN d.operator_parked <> 0 THEN 1 ELSE 0 END) AS parked_groups,
              SUM(CASE WHEN d.operator_parked = 0 AND d.attempts >= $1 THEN 1 ELSE 0 END) AS failed_groups,
              (SELECT e.last_error FROM search_index_dirty e
                WHERE e.connector_id = d.connector_id AND e.dirty <> 0
                  AND e.operator_parked = 0 AND e.attempts >= $1 AND e.last_error IS NOT NULL
                  AND (NOT $2::boolean OR e.words_checked_revision IS DISTINCT FROM e.revision)
                ORDER BY e.next_attempt_at DESC NULLS LAST, e.connector_instance_id ASC, e.stream ASC LIMIT 1) AS last_error,
              (SELECT e.next_attempt_at FROM search_index_dirty e
                WHERE e.connector_id = d.connector_id AND e.dirty <> 0
                  AND e.operator_parked = 0 AND e.attempts >= $1 AND e.last_error IS NOT NULL
                  AND (NOT $2::boolean OR e.words_checked_revision IS DISTINCT FROM e.revision)
                ORDER BY e.next_attempt_at DESC NULLS LAST, e.connector_instance_id ASC, e.stream ASC LIMIT 1) AS last_error_at
       FROM search_index_dirty d
       WHERE d.dirty <> 0 AND (NOT $2::boolean OR d.words_checked_revision IS DISTINCT FROM d.revision)
       GROUP BY d.connector_id
       ORDER BY d.connector_id ASC
       LIMIT 1024`,
      [SEARCH_INDEX_BLOCKED_AFTER_FAILURES, wordsOnly]
    );
    rows = result.rows;
  } else {
    const wordsOnlyFlag = wordsOnly ? 1 : 0;
    // REVIEWED-BOUNDED: small_enumeration_table — one row per connector.
    rows = allowUnboundedReadAcknowledged<Row>(referenceQueries.searchIndexDirtyBacklogByConnector, [
      SEARCH_INDEX_BLOCKED_AFTER_FAILURES,
      SEARCH_INDEX_BLOCKED_AFTER_FAILURES,
      wordsOnlyFlag,
      SEARCH_INDEX_BLOCKED_AFTER_FAILURES,
      wordsOnlyFlag,
      wordsOnlyFlag,
    ]);
  }
  return rows.map((row) => ({
    connectorId: row.connector_id,
    dirtyGroups: Number(row.dirty_groups),
    failedGroups: Number(row.failed_groups ?? 0),
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
    parkedGroups: Number(row.parked_groups ?? 0),
  }));
}

export async function countDirtySearchIndexScopes(): Promise<number> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ n: string | number }>(
      "SELECT COUNT(*)::text AS n FROM search_index_dirty WHERE dirty <> 0"
    );
    return Number(result.rows[0]?.n ?? 0);
  }
  const row = getOne<{ n: number }>(referenceQueries.searchIndexDirtyCountDirty, []);
  return row?.n ?? 0;
}

/** The stream a canonical semantic scope key (`[stream, field]` JSON) names, or null for anything else. */
function streamOfSemanticScopeKey(scopeKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(scopeKey);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
}

/** Startup failures preserve retry policy; ingest alone resets changed-input history.
 * Discover extant streams inside the same instance fence as deletion. No instance
 * row is required for legacy direct ingest, but retained/index state is required.
 */
export async function markStartupSearchIndexFailure({
  connectorId,
  connectorInstanceId,
  generation,
  needsFullCheck = true,
}: {
  connectorId: string;
  connectorInstanceId: string;
  generation: number;
  /** False only when the word pass finished and search by meaning did not get its turn: its saved position holds. */
  needsFullCheck?: boolean;
}): Promise<void> {
  await withConnectorInstanceControlPlaneWrite(connectorInstanceId, async () => {
    assertCurrentStorageGeneration(generation);
    const now = new Date().toISOString();
    if (isPostgresStorageBackend()) {
      await withPostgresTransaction(
        async (client) => {
          assertCurrentStorageGeneration(generation);
          const extant = await client.query<{ stream: string }>(
            `SELECT stream FROM records WHERE connector_instance_id = $1 AND connector_id = $2
           UNION SELECT stream FROM lexical_search_meta WHERE connector_instance_id = $1 AND connector_id = $2
           UNION SELECT stream FROM semantic_search_meta WHERE connector_instance_id = $1 AND connector_id = $2
           UNION SELECT stream FROM semantic_search_backfill_progress WHERE connector_instance_id = $1 AND connector_id = $2
           UNION SELECT stream FROM lexical_search_index WHERE connector_instance_id = $1 AND connector_id = $2`,
            [connectorInstanceId, connectorId]
          );
          // Decode semantic keys here, not with a SQL jsonb cast: one malformed key
          // must not fail the whole mark. Untrusted keys name no stream and are left
          // for the repair that fails closed on them (same rule as the SQLite query).
          // Loose index scan: one probe per scope key, not one read per entry.
          const blobKeys = await client.query<{ scope_key: string }>(
            `WITH RECURSIVE scopes(scope_key) AS (
               (SELECT scope_key FROM semantic_search_blob
                 WHERE connector_instance_id = $1
                 ORDER BY scope_key COLLATE "C" LIMIT 1)
               UNION ALL
               SELECT next_scope.scope_key FROM scopes prior
               CROSS JOIN LATERAL (
                 SELECT scope_key FROM semantic_search_blob
                  WHERE connector_instance_id = $1
                    AND scope_key COLLATE "C" > prior.scope_key COLLATE "C"
                  ORDER BY scope_key COLLATE "C" LIMIT 1
               ) next_scope
             )
             SELECT scope_key FROM scopes
             WHERE EXISTS (SELECT 1 FROM semantic_search_blob entry
                            WHERE entry.connector_instance_id = $1 AND entry.connector_id = $2
                              AND entry.scope_key COLLATE "C" = scopes.scope_key COLLATE "C")`,
            [connectorInstanceId, connectorId]
          );
          const streams = new Set(extant.rows.map((row) => row.stream));
          for (const { scope_key: scopeKey } of blobKeys.rows) {
            const stream = streamOfSemanticScopeKey(scopeKey);
            if (stream !== null) {
              streams.add(stream);
            }
          }
          for (const stream of streams) {
            // Extant orphan streams must also be repaired even after manifest removal.
            assertCurrentStorageGeneration(generation);
            // biome-ignore lint/performance/noAwaitInLoops: One connection's stream batch shares its deletion fence and transaction.
            await client.query(
              `INSERT INTO search_index_dirty(connector_instance_id, connector_id, stream, dirty, marked_at, revision, operator_parked, needs_full_check, marks_since_full_check)
             SELECT $1, $2, $3, 1, $4, 1, 0, $5::integer, 1 - $5::integer
             WHERE NOT EXISTS (SELECT 1 FROM connector_instances WHERE connector_instance_id = $1 AND connector_id <> $2)
               AND NOT EXISTS (SELECT 1 FROM connector_instance_tombstones WHERE connector_instance_id = $1)
             ON CONFLICT(connector_instance_id, stream) DO UPDATE SET
               connector_id = excluded.connector_id,
               marked_at = CASE WHEN search_index_dirty.dirty <> 0 THEN search_index_dirty.marked_at ELSE excluded.marked_at END,
               attempts = CASE WHEN search_index_dirty.dirty <> 0 OR search_index_dirty.operator_parked <> 0 THEN search_index_dirty.attempts ELSE 0 END,
               next_attempt_at = CASE WHEN search_index_dirty.dirty <> 0 OR search_index_dirty.operator_parked <> 0 THEN search_index_dirty.next_attempt_at ELSE NULL END,
               dirty = 1,
               needs_full_check = GREATEST(search_index_dirty.needs_full_check, excluded.needs_full_check),
               marks_since_full_check = CASE WHEN excluded.needs_full_check <> 0
                 THEN 0 ELSE search_index_dirty.marks_since_full_check + 1 END,
               revision = search_index_dirty.revision + 1`,
              [connectorInstanceId, connectorId, stream, now, Number(needsFullCheck)]
            );
          }
          assertCurrentStorageGeneration(generation);
        },
        { lockConnectorInstanceId: connectorInstanceId }
      );
      return;
    }
    writeTransaction(() => {
      assertCurrentStorageGeneration(generation);
      for (const { stream } of [
        ...iterate<{ stream: string }>(
          referenceQueries.searchIndexDirtyStartupStreams,
          Array.from({ length: 7 }, () => [connectorInstanceId, connectorId]).flat()
        ),
      ]) {
        exec(referenceQueries.searchIndexDirtyMarkStartupFailure, [
          connectorInstanceId,
          connectorId,
          stream,
          now,
          Number(needsFullCheck),
          Number(needsFullCheck),
          connectorInstanceId,
          connectorId,
          connectorInstanceId,
        ]);
      }
    });
  });
}

/**
 * Two PostgreSQL CTEs, `<table>_ids(id)` and `<table>_scopes(id, scope)`: the
 * connections of a large table and the streams (or scope keys) of each. Loose
 * index scan: one probe per connection and per scope, not one read per row.
 */
function postgresScopesOf(table: string, scope: string): string {
  return `${table}_ids(id) AS (
         SELECT min(connector_instance_id) FROM ${table}
         UNION ALL
         SELECT (SELECT min(t.connector_instance_id) FROM ${table} t WHERE t.connector_instance_id > prior.id)
         FROM ${table}_ids prior WHERE prior.id IS NOT NULL
       ), ${table}_scopes(id, scope) AS (
         SELECT ids.id, (SELECT min(${scope}) FROM ${table} t WHERE t.connector_instance_id = ids.id)
         FROM ${table}_ids ids WHERE ids.id IS NOT NULL
         UNION ALL
         SELECT prior.id,
                (SELECT min(${scope}) FROM ${table} t WHERE t.connector_instance_id = prior.id AND ${scope} > prior.scope)
         FROM ${table}_scopes prior WHERE prior.scope IS NOT NULL
       )`;
}

/**
 * Every instance that holds records or search-index state for a connector. Instances with neither cannot need a ticket.
 *
 * One connection can hold rows of two connector ids: the local-device migration
 * renames the connection and its `local-device:` rows only, so rows under
 * another older id stay, and later saves add rows under the current id. So the
 * connector is read from the rows. Saves set the id and a new version together,
 * so the oldest and newest record of a stream show both ids; a delete on SQLite
 * keeps the older id with a new version, so for the connector that the
 * connection names, any record counts. Index entries have no version; their
 * first and last record key are read.
 */
export async function listStartupSearchIndexInstances(connectorId: string): Promise<string[]> {
  if (isPostgresStorageBackend()) {
    // ORDER BY with LIMIT, not EXISTS: the planner can turn EXISTS into one read of the whole table.
    // CASE, not AND: a connection without a connector_instances row gives NULL, and AND would still read its records.
    const result = await postgresQuery<{ connector_instance_id: string }>(
      `WITH RECURSIVE ${postgresScopesOf("records", "t.stream")},
       ${postgresScopesOf("lexical_search_index", "t.stream")},
       ${postgresScopesOf("semantic_search_blob", 't.scope_key COLLATE "C"')}
       SELECT id AS connector_instance_id FROM records_scopes s WHERE scope IS NOT NULL AND (
         $1 = (SELECT connector_id FROM records WHERE connector_instance_id = s.id AND stream = s.scope ORDER BY version LIMIT 1)
         OR $1 = (SELECT connector_id FROM records WHERE connector_instance_id = s.id AND stream = s.scope ORDER BY version DESC LIMIT 1))
       UNION SELECT id FROM records_ids s WHERE
         CASE WHEN $1 = (SELECT connector_id FROM connector_instances WHERE connector_instance_id = s.id)
              THEN (SELECT true FROM records WHERE connector_instance_id = s.id AND connector_id = $1 ORDER BY stream, version LIMIT 1) END
       UNION SELECT id FROM lexical_search_index_scopes s WHERE scope IS NOT NULL AND (
         $1 = (SELECT connector_id FROM lexical_search_index WHERE connector_instance_id = s.id AND stream = s.scope ORDER BY record_key LIMIT 1)
         OR $1 = (SELECT connector_id FROM lexical_search_index WHERE connector_instance_id = s.id AND stream = s.scope ORDER BY record_key DESC LIMIT 1))
       UNION SELECT id FROM semantic_search_blob_scopes s WHERE scope IS NOT NULL AND (
         $1 = (SELECT connector_id FROM semantic_search_blob WHERE connector_instance_id = s.id AND scope_key COLLATE "C" = s.scope ORDER BY record_key COLLATE "C" LIMIT 1)
         OR $1 = (SELECT connector_id FROM semantic_search_blob WHERE connector_instance_id = s.id AND scope_key COLLATE "C" = s.scope ORDER BY record_key COLLATE "C" DESC LIMIT 1))
       UNION SELECT connector_instance_id FROM lexical_search_meta WHERE connector_id = $1
       UNION SELECT connector_instance_id FROM semantic_search_meta WHERE connector_id = $1
       UNION SELECT connector_instance_id FROM semantic_search_backfill_progress WHERE connector_id = $1`,
      [connectorId]
    );
    return result.rows.map((row) => row.connector_instance_id);
  }
  return [
    ...iterate<{ connector_instance_id: string }>(
      referenceQueries.searchIndexDirtyStartupIndexInstances,
      [connectorId]
    ),
  ].map((row) => row.connector_instance_id);
}

/** True when any instance of the connector still holds semantic index state (meta, progress or vectors). */
export async function connectorHasRetainedSemanticState(connectorId: string): Promise<boolean> {
  if (isPostgresStorageBackend()) {
    const result = await postgresQuery<{ present: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM semantic_search_meta WHERE connector_id = $1
         UNION ALL SELECT 1 FROM semantic_search_backfill_progress WHERE connector_id = $1
         UNION ALL SELECT 1 FROM semantic_search_blob WHERE connector_id = $1
       ) AS present`,
      [connectorId]
    );
    return result.rows[0]?.present === true;
  }
  const row = getOne<{ present: number }>(
    referenceQueries.searchIndexDirtyStartupSemanticState,
    Array.from({ length: 4 }, () => connectorId)
  );
  return row?.present === 1;
}
