// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Bounded reconcile of scope-keyed search-index dirty flags
 * (search_index_dirty, see stores/search-index-dirty-store.ts).
 *
 * For each dirty (connector_instance_id, stream) scope, this re-runs the
 * EXISTING exact-comparison drift-check + idempotent rebuild-if-needed for
 * both index kinds (search.ts's lexicalIndexBackfillForManifest,
 * search-semantic.ts's semanticIndexBackfillForManifest), scoped to that one
 * connector instance via `storage_binding.connector_instance_id` -- the same
 * mechanism production owner-bound manifests already use to pin backfill
 * scope. Both backfills are already correctness-proven no-ops when the
 * scope is actually in sync (I2's fix makes the semantic comparison exact;
 * the lexical comparison was already exact), so calling them unconditionally
 * for a dirty scope is cheap in the common case and a real (bounded, per-
 * connector) rebuild only when something is actually missing.
 *
 * A scope's dirty flag is cleared ONLY after both backfills complete
 * without throwing for that scope -- clearing does not mean "we found and
 * fixed drift," it means "we checked and there is none left, or we just
 * fixed what there was." A thrown error leaves the flag set and records
 * structured evidence (I6) instead of only a console.warn line.
 */

import { getOne, transaction } from "../lib/db.ts";
import { withoutAppReadScope } from "./app-read-scope.ts";
import { ConnectorInstanceAdmissionError, ConnectorInstanceStalledError } from "./connector-instance-write-coordinator.ts";
import {
  assertConnectorManifestStreamAbsentSync,
  assertConnectorManifestStreamAbsentWithClient,
  assertConnectorManifestStreamSubsetSync,
  assertConnectorManifestStreamSubsetWithClient,
} from "./connector-manifest-write-fence.ts";
import { LocalTransformerExecutorError } from "./local-transformer-executor.ts";
import { systemScope } from "./person-scope.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresBulkTransaction } from "./postgres-storage.ts";
import { referenceQueries } from "./queries/index.ts";
import { lexicalIndexBackfillForManifest } from "./search.ts";
import {
  backendStorageIdentity,
  canDeferUnavailableDeviceSemanticWork,
  getSemanticBackend,
  hasSemanticIndexState,
  observeSemanticModelReadiness,
  SemanticBackfillIncompleteError,
  SemanticWorkAdmissionError,
  semanticIndexBackfillForManifest,
} from "./search-semantic.ts";
import { LexicalWordsUpgradePendingError } from "./search-words-upgrade.ts";
import { currentStorageGeneration, isCurrentStorageGeneration } from "./storage-generation.ts";
import {
  clearSearchIndexDirty,
  clearSearchIndexDirtySync,
  countDirtySearchIndexScopes,
  type DirtySearchIndexScope,
  listDirtySearchIndexScopes,
  recordSearchIndexDirtyEvidence,
  recordSearchIndexDirtyFailure,
  recordSearchIndexWordsChecked,
  SEMANTIC_BACKEND_ABSENT_ERROR,
  SEMANTIC_MODEL_UNAVAILABLE_ERROR,
} from "./stores/search-index-dirty-store.ts";

const INDEX_CHECK_SCOPE = systemScope("the server checks the search index of every connection");

interface ConnectorManifestRow {
  manifest: string | Record<string, unknown>;
}

type LexicalBackfillOptions = Parameters<typeof lexicalIndexBackfillForManifest>[0];
type SemanticBackfillOptions = Parameters<typeof semanticIndexBackfillForManifest>[0];

async function getRegisteredManifestById(connectorId: string): Promise<Record<string, unknown> | null> {
  if (isPostgresStorageBackend()) {
    const {
      rows: [row],
    } = await postgresQuery<ConnectorManifestRow>("SELECT manifest FROM connectors WHERE connector_id = $1", [
      connectorId,
    ]);
    if (!row) {
      return null;
    }
    return typeof row.manifest === "string" ? safeParseManifest(row.manifest) : row.manifest;
  }
  const row = getOne<ConnectorManifestRow>(referenceQueries.authConnectorsGetManifestById, [connectorId]);
  if (!row?.manifest) {
    return null;
  }
  return typeof row.manifest === "string" ? safeParseManifest(row.manifest) : row.manifest;
}

function safeParseManifest(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function declaresSemanticFields(manifestStream: Record<string, unknown>): boolean {
  const query = manifestStream.query as { search?: { semantic_fields?: unknown } } | undefined;
  const fields = query?.search?.semantic_fields;
  return Array.isArray(fields) && fields.length > 0;
}

/**
 * `converged`: the clear's revision CAS applied -- this scope's index was
 * proven in sync and no write raced past the check.
 * `recontended`: the backfills themselves threw nothing, but the clear's
 * revision CAS was a no-op -- a concurrent write re-dirtied this scope
 * AFTER this round read it and BEFORE the clear ran, so the fresh mark
 * correctly survives. This is NOT a reconcile failure: nothing was proven
 * wrong, the scope just needs another round to check the newer state. It
 * must not be counted or evidenced the same as `failed`, which reflects the
 * backfills/storage-fence themselves throwing.
 * `incomplete`: shutdown interrupted verification; keep dirty without failure backoff.
 * `failed`: a backfill or the storage-generation fence threw; structured
 * failure evidence was recorded (or dropped as a lifecycle race) and the
 * scope's dirty flag is left untouched.
 */
export type ReconcileScopeOutcome = "converged" | "failed" | "recontended" | "incomplete";

export interface ReconcileScopeResult {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly outcome: ReconcileScopeOutcome;
  readonly stream: string;
}

/** Thrown by the fence gate inside reconcileSearchIndexDirtyScope/runScopeBackfills to short-circuit to a dropped-work outcome. */
class ScopeStorageGenerationStaleError extends Error {}

function assertStorageGenerationCurrent(generation: number): void {
  if (!isCurrentStorageGeneration(generation)) {
    throw new ScopeStorageGenerationStaleError();
  }
}

type ReconcilePhaseHook =
  | ((point: string, context: { connectorInstanceId: string; stream: string }) => void | Promise<void>)
  | null;
let reconcilePhaseHook: ReconcilePhaseHook = null;

/** Test-only async pause seam inside one scope's reconcile; production installs none. */
export function __setSearchIndexReconcilePhaseHookForTest(hook: ReconcilePhaseHook): void {
  reconcilePhaseHook = hook;
}

/**
 * Records "retained dirty, here is why" evidence for a scope. It can run after
 * awaits that span a storage close and re-init, and the revision check cannot
 * tell the new database from the old one (both can hold the same revision), so
 * the generation is re-checked right before the write.
 */
async function recordScopeRetainedEvidence(
  scope: DirtySearchIndexScope,
  generation: number,
  message: string
): Promise<void> {
  const { connectorInstanceId, stream } = scope;
  await reconcilePhaseHook?.("before-retained-evidence", { connectorInstanceId, stream });
  assertStorageGenerationCurrent(generation);
  await recordSearchIndexDirtyFailure({ connectorInstanceId, stream }, scope.revision, message);
}

/**
 * Runs both backfills for one already-resolved (manifest, targetStream)
 * pair, pinned to this exact connector instance, then clears the scope's
 * dirty flag. Extracted from reconcileSearchIndexDirtyScope specifically to
 * keep the generation-fence recheck sequence (one call per storage-touching
 * step, see that function's doc comment) at a shallower nesting depth than
 * the manifest/stream resolution it runs after.
 */
async function runScopeBackfills(
  scope: DirtySearchIndexScope,
  manifest: Record<string, unknown>,
  targetStream: Record<string, unknown> | null,
  generation: number,
  signal?: AbortSignal
): Promise<ReconcileScopeResult> {
  const { connectorId, connectorInstanceId, stream } = scope;
  // Narrowed to the ONE dirty stream, not the whole manifest: the
  // maintenance-sweep addendum flagged that the underlying backfill loops
  // have no wall-clock deadline of their own, so bounding the manifest to
  // exactly the stream that needs checking keeps one reconcile round's
  // worst case proportional to one stream's drift-check, not every stream
  // this connector declares.
  //
  // A stream the manifest no longer declares is still an exact dirty scope.
  // Pass an absence-fenced sentinel so index-only rows can be deleted even
  // when their metadata row was already lost, without sweeping sibling streams.
  const removedStream = targetStream === null;
  const pinnedManifest = {
    ...manifest,
    connector_id: connectorId,
    storage_binding: { connector_instance_id: connectorInstanceId },
    streams: removedStream ? [{ name: stream, absentStream: stream }] : [targetStream],
  };

  // Scope-pinned reconcile never sweeps sibling streams. Removed-stream
  // cleanup uses its explicit absence-fenced sentinel above.
  // Words that were proven right at this very mark stay so while the meanings wait for their model or are interrupted.
  if (scope.wordsCheckedRevision !== scope.revision) {
    await lexicalIndexBackfillForManifest({
      generation,
      manifest: pinnedManifest,
      orphanStreamCleanup: false,
      signal,
      verifyContent: !removedStream,
      needsFullCheck: scope.needsFullCheck,
    } as unknown as LexicalBackfillOptions);
    assertStorageGenerationCurrent(generation);
    if (!signal?.aborted) {
      await recordSearchIndexWordsChecked(INDEX_CHECK_SCOPE, { connectorInstanceId, stream }, scope.revision);
    }
  }

  // Distinguish "this stream does not declare semantic_fields" (semantic
  // participation was never configured here -- clearing is correct, there
  // is nothing to prove) from "this stream DOES declare semantic_fields but
  // no server-wide backend is currently configured" (review-flagged gap:
  // getSemanticBackend() returning null here could mean semantic retrieval
  // is intentionally disabled for the whole server, OR that the backend is
  // temporarily unavailable/warming -- either way, clearing the combined
  // dirty flag in that case would silently declare "semantic is in sync"
  // for a scope whose semantic index was never actually checked,
  // permanently dropping pending proof). When semantic is configured for
  // this stream but no backend exists right now, this reconcile only
  // proves LEXICAL is in sync; the semantic half stays unproven and the
  // flag is deliberately left set (with distinct evidence, not a generic
  // failure) so a later attempt -- once a backend exists -- still gets a
  // chance to actually check it.
  const semanticFieldsDeclared = targetStream !== null && declaresSemanticFields(targetStream);
  const semanticBackend = getSemanticBackend();
  const semanticIdentity = semanticBackend ? backendStorageIdentity(semanticBackend) : null;
  // The same holds for cleanup debt: a stream that no longer declares
  // semantic fields (or left the manifest) but still has semantic state for
  // this connection needs the semantic pass to remove it. Deleting through
  // the fenced repair path needs the backend, so without one the scope stays
  // dirty and is retried when a backend is configured.
  if (!(semanticFieldsDeclared || semanticBackend) && (await hasSemanticIndexState({ connectorInstanceId, stream }))) {
    await recordScopeRetainedEvidence(
      scope,
      generation,
      "stale semantic index state remains for this stream but no semantic backend is currently configured; cleanup is pending, dirty flag retained"
    );
    return { connectorId, connectorInstanceId, outcome: "failed", stream };
  }
  if (semanticFieldsDeclared && (!semanticBackend || canDeferUnavailableDeviceSemanticWork())) {
    await recordScopeRetainedEvidence(
      scope,
      generation,
      semanticBackend
        ? SEMANTIC_MODEL_UNAVAILABLE_ERROR
        : SEMANTIC_BACKEND_ABSENT_ERROR
    );
    return { connectorId, connectorInstanceId, outcome: "failed", stream };
  }
  if (semanticBackend) {
    // The lexical sentinel names only the removed stream. The semantic pass gets
    // the full declared list, to check that the manifest is still the stored one,
    // and the removed stream's name, so that it reads no declared stream: a source
    // can keep sending a removed stream, and each such sync comes here.
    await semanticIndexBackfillForManifest({
      generation,
      manifest: removedStream ? { ...pinnedManifest, streams: manifest.streams as unknown[] } : pinnedManifest,
      orphanStreamCleanup: removedStream,
      removedStream: removedStream ? stream : null,
      signal,
    } as unknown as SemanticBackfillOptions);
    assertStorageGenerationCurrent(generation);
  }

  // CAS on scope.revision (captured when this round listed the scope,
  // before either backfill ran), NOT scope.markedAt: two durable marks
  // within the same millisecond can share an identical marked_at string,
  // but revision is atomically incremented exactly once per mark and can
  // never collide. If a concurrent write re-dirtied this scope mid-scan,
  // revision has since advanced and this clear is a deliberate no-op --
  // the fresh dirty mark survives for the next round instead of being
  // silently discarded. This is `recontended`, NOT `failed`: the scans
  // above may well have converged everything they saw, just not the write
  // that raced past them, so no failure evidence is recorded and the
  // scope's existing backoff state is left untouched.
  const assertCompletionCurrent = () => {
    assertStorageGenerationCurrent(generation);
    if (signal?.aborted) throw new SemanticBackfillIncompleteError("semantic verification interrupted");
    const currentBackend = getSemanticBackend();
    if (
      semanticBackend !== currentBackend ||
      (currentBackend && backendStorageIdentity(currentBackend) !== semanticIdentity)
    ) {
      throw new Error("semantic backend changed before dirty completion");
    }
  };
  const key = { connectorInstanceId, stream };
  const cleared = isPostgresStorageBackend()
    ? await withPostgresBulkTransaction(
        async (client) => {
          if (removedStream) {
            await assertConnectorManifestStreamAbsentWithClient(client, connectorId, stream);
          } else {
            await assertConnectorManifestStreamSubsetWithClient(client, connectorId, pinnedManifest);
          }
          assertCompletionCurrent();
          const applied = await clearSearchIndexDirty(key, scope.revision, new Date().toISOString(), client);
          assertCompletionCurrent();
          return applied;
        },
        { lockConnectorInstanceId: connectorInstanceId }
      )
    : transaction(() => {
        if (removedStream) {
          assertConnectorManifestStreamAbsentSync(connectorId, stream);
        } else {
          assertConnectorManifestStreamSubsetSync(connectorId, pinnedManifest);
        }
        assertCompletionCurrent();
        return clearSearchIndexDirtySync(key, scope.revision, new Date().toISOString());
      });
  return { connectorId, connectorInstanceId, outcome: cleared ? "converged" : "recontended", stream };
}

/**
 * Reconcile ONE dirty scope: re-run both backfills pinned to this exact
 * connector instance, then clear the flag on success or record structured
 * failure evidence and leave it set on error.
 *
 * Storage-lifecycle fence (server/storage-generation.ts): `generation` is
 * captured by the caller at round-start. `assertStorageGenerationCurrent`
 * re-checks it before every storage-touching step below (and inside
 * runScopeBackfills). A check only proves the generation was current at that
 * moment, so the awaits inside the two backfills are covered too: this
 * function passes `generation` to both, and each backfill re-checks it
 * immediately before every write it makes (see withLexicalBackfillWrite in
 * search.ts and assertSemanticRepairBackend in search-semantic.ts). A
 * mismatch at any gate means the work is dropped silently: the scope's
 * dirty flag is left untouched (never cleared, no failure evidence written)
 * and converges on the NEW generation's own reconcile, same as any other
 * dropped deferred job.
 */
export async function reconcileSearchIndexDirtyScope(
  scope: DirtySearchIndexScope,
  generation: number = currentStorageGeneration(),
  signal?: AbortSignal
): Promise<ReconcileScopeResult> {
  const { connectorId, connectorInstanceId, stream } = scope;
  // One reconcile per scope per process. The sweep, the read-time self-heal
  // and the post-install repair can all reach the same scope; a second run
  // would embed the same records again. A second caller gets `incomplete`;
  // the scope stays dirty until the running reconcile clears it.
  const inFlightKey = `${connectorInstanceId}\u0000${stream}`;
  if (scopesInFlight.has(inFlightKey)) {
    return { connectorId, connectorInstanceId, outcome: "incomplete", stream };
  }
  scopesInFlight.add(inFlightKey);
  try {
    return await reconcileSearchIndexDirtyScopeOnce(scope, generation, signal);
  } finally {
    scopesInFlight.delete(inFlightKey);
  }
}

const scopesInFlight = new Set<string>();

/**
 * Reconcile every eligible dirty scope of one connector, for example right
 * after an install published a new manifest. Throws when any scope failed;
 * the failure is already recorded on the scope with its backoff.
 */
export async function reconcileConnectorSearchIndexScopes(
  connectorId: string,
  signal?: AbortSignal
): Promise<ReconcileScopeResult[]> {
  const generation = currentStorageGeneration();
  const results: ReconcileScopeResult[] = [];
  for (const scope of await listDirtySearchIndexScopes(10_000, { connectorId })) {
    // A stopped repair starts no further scope; the scopes left stay dirty for the sweep.
    signal?.throwIfAborted();
    results.push(await reconcileSearchIndexDirtyScope(scope, generation, signal));
  }
  const failed = results.filter((result) => result.outcome === "failed");
  if (failed.length > 0) {
    throw new Error(
      `Search-index repair failed for ${String(failed.length)} scope(s) of ${connectorId}: ${failed
        .map((result) => `${result.connectorInstanceId}/${result.stream}`)
        .join(", ")}; they stay dirty and the maintenance sweep retries them.`
    );
  }
  return results;
}

/**
 * Index the words of what one connection saved after the saved position of each dirty stream. It leaves the mark: the
 * meanings are still owed, and a full reconcile proves both. That reconcile takes a stream's words and then its
 * meanings, which can take hours with a slow model, and nothing else looks at the stream's newer words meanwhile.
 */
export async function catchUpConnectionSearchWords(connectorInstanceId: string, generation: number): Promise<void> {
  for (const { connectorId, stream } of await listDirtySearchIndexScopes(10_000, { connectorInstanceId })) {
    assertStorageGenerationCurrent(generation);
    // biome-ignore lint/performance/noAwaitInLoops: one stream at a time, as in a reconcile round.
    const manifest = await getRegisteredManifestById(connectorId);
    const streams = Array.isArray(manifest?.streams) ? (manifest.streams as Record<string, unknown>[]) : [];
    const targetStream = streams.find((candidate) => candidate?.name === stream);
    if (targetStream) {
      await lexicalIndexBackfillForManifest({
        generation,
        manifest: {
          ...manifest,
          connector_id: connectorId,
          storage_binding: { connector_instance_id: connectorInstanceId },
          streams: [targetStream],
        },
        orphanStreamCleanup: false,
      } as unknown as LexicalBackfillOptions);
    }
  }
}

/**
 * The work did not get its turn: the error is no evidence of a fault in the index. It does not say
 * that nothing was written before; a pass can lose its turn between two pages.
 */
export function neverRanThisScopesWork(err: unknown): boolean {
  return (
    err instanceof ConnectorInstanceAdmissionError ||
    err instanceof ConnectorInstanceStalledError ||
    // Refused before any embedding started: the shared embedding slot was full.
    err instanceof SemanticWorkAdmissionError ||
    err instanceof LexicalWordsUpgradePendingError ||
    (err instanceof LocalTransformerExecutorError &&
      (err.code === "transformer_session_restarted" || err.code === "transformer_work_busy"))
  );
}

async function reconcileSearchIndexDirtyScopeOnce(
  scope: DirtySearchIndexScope,
  generation: number,
  signal?: AbortSignal
): Promise<ReconcileScopeResult> {
  const { connectorId, connectorInstanceId, stream } = scope;
  try {
    if (signal?.aborted) return { connectorId, connectorInstanceId, outcome: "incomplete", stream };
    assertStorageGenerationCurrent(generation);
    const manifest = await getRegisteredManifestById(connectorId);
    assertStorageGenerationCurrent(generation);
    const manifestStreams = Array.isArray(manifest?.streams) ? (manifest.streams as Record<string, unknown>[]) : null;
    const targetStream = manifestStreams?.find((candidate) => candidate?.name === stream) ?? null;
    if (!manifest) {
      // A missing/unparseable manifest cannot prove this scope is obsolete.
      // Use the shared revision-fenced failure path: retain dirty and back off
      // so unavailable manifests cannot monopolize the oldest-first page.
      throw new Error("registered connector manifest is missing or unparseable; dirty flag retained");
    }
    return await runScopeBackfills(scope, manifest, targetStream, generation, signal);
  } catch (err) {
    if (err instanceof SemanticBackfillIncompleteError || signal?.aborted) {
      return { connectorId, connectorInstanceId, outcome: "incomplete", stream };
    }
    if (err instanceof ScopeStorageGenerationStaleError || !isCurrentStorageGeneration(generation)) {
      // The failure itself may BE storage having closed mid-flight; writing
      // evidence would touch a different generation's table under the same
      // scope key. Matches scheduleRecordIndexMaintenance's identical
      // re-check in records.ts.
      return { connectorId, connectorInstanceId, outcome: "failed", stream };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (neverRanThisScopesWork(err)) {
      // The scope's own work did not get its turn (its connection's writer
      // queue was full, the embedding slot was full, or the embedding child was
      // torn down for another job's deadline). That is not evidence about the scope: leave attempts
      // and the retry time alone and let the next round try it again. One
      // attempt per scope per round, and rounds are paced by the sweep.
      await recordSearchIndexDirtyEvidence({ connectorInstanceId, stream }, message).catch(() => {
        // Best-effort diagnostics, as below.
      });
      return { connectorId, connectorInstanceId, outcome: "incomplete", stream };
    }
    await recordSearchIndexDirtyFailure({ connectorInstanceId, stream }, scope.revision, message).catch(() => {
      // Evidence write is itself best-effort; never mask the original failure.
    });
    return { connectorId, connectorInstanceId, outcome: "failed", stream };
  }
}

export interface SearchIndexDirtyReconcileRoundResult {
  readonly attempted: number;
  readonly failed: number;
  readonly incomplete: boolean;
  /**
   * A scope whose clear CAS was a no-op because a concurrent write
   * re-dirtied it between this round's listing and its clear (see
   * ReconcileScopeOutcome's `recontended` case). Counted separately from
   * `failed`: nothing was proven wrong for these scopes, they simply need
   * another round to check the newer state their own write already
   * re-flagged. Folding this into `failed` would misreport ordinary,
   * expected contention as a reconcile defect.
   */
  readonly recontended: number;
  readonly succeeded: number;
}

const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_MAX_DURATION_MS = 2000;

/**
 * One bounded reconcile round: page through currently-dirty scopes
 * (oldest-first), reconcile each within a wall-clock deadline, and report
 * how many were attempted/succeeded/failed. `incomplete: true` means more
 * dirty scopes existed than this round's page/time budget allowed --
 * exactly the maxDurationMs/page-bound shape the connector-summary
 * maintenance sweep already uses (addendum-flagged gap in the prior
 * backfill passes, which have no wall-clock deadline at all).
 */
export async function runSearchIndexDirtyReconcileRound(options?: {
  readonly maxDurationMs?: number;
  readonly pageSize?: number;
  readonly signal?: AbortSignal;
}): Promise<SearchIndexDirtyReconcileRoundResult> {
  const pageSize = options?.pageSize ?? DEFAULT_PAGE_SIZE;
  const deadline = Date.now() + (options?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  // Storage-lifecycle fence: captured ONCE for the whole round. Every scope
  // in this round re-checks against this same captured value (not a fresh
  // currentStorageGeneration() read per scope) so a storage close/reinit
  // partway through a round consistently drops the REST of that round
  // rather than silently resuming against a new, unrelated handle.
  const generation = currentStorageGeneration();
  await observeSemanticModelReadiness(INDEX_CHECK_SCOPE);
  const scopes = await listDirtySearchIndexScopes(pageSize);

  const outcomeCounts: Record<ReconcileScopeOutcome, number> = {
    converged: 0,
    failed: 0,
    incomplete: 0,
    recontended: 0,
  };
  let incomplete = false;
  let attempted = 0;

  for (const scope of scopes) {
    if (options?.signal?.aborted || Date.now() >= deadline || !isCurrentStorageGeneration(generation)) {
      incomplete = true;
      break;
    }
    attempted += 1;
    // biome-ignore lint/performance/noAwaitInLoops: Bounded round; each scope's reconcile is independent but sequential to keep this sweep's DB load predictable.
    const result = await reconcileSearchIndexDirtyScope(scope, generation, options?.signal);
    outcomeCounts[result.outcome] += 1;
  }

  return {
    attempted,
    failed: outcomeCounts.failed,
    incomplete: incomplete || outcomeCounts.incomplete > 0 || scopes.length >= pageSize,
    recontended: outcomeCounts.recontended,
    succeeded: outcomeCounts.converged,
  };
}

// ---------------------------------------------------------------------------
// Read-time self-heal (I3) -- mirrors buildAutoReconciledRetainedSizeProjection
// (routes/ref-dataset.ts) in spirit (a cheap check + cooldown gate at read
// time accelerates convergence beyond the periodic sweep's own tick), but is
// DELIBERATELY NON-BLOCKING here where that pattern is not: a single dirty
// scope's lexical/semantic backfill has no internal wall-clock bound (only
// runSearchIndexDirtyReconcileRound's deadline check runs BETWEEN scopes,
// never within one), so a search request that awaited this could hang for
// an unbounded duration. A search request must never await an unbounded
// reconcile -- this fires a bounded round in the background and returns
// immediately, every time, regardless of outcome.
//
// In-flight dedup (not just a cooldown) matters here specifically because
// this is now fire-and-forget: without it, N concurrent requests arriving
// while a backlog exists would each launch their own background reconcile
// round, multiplying DB load with no benefit (they would all converge the
// same handful of oldest-dirty scopes). Cooldown-after-failure still
// applies on top, exactly as before, to rate-limit repeated attempts
// against a systemically failing reconcile path.
// ---------------------------------------------------------------------------

const SEARCH_INDEX_DIRTY_AUTO_RECONCILE_FAILURE_COOLDOWN_MS = 30_000;
let searchIndexDirtyAutoReconcileRetryAfterMs = 0;
let searchIndexDirtySelfHealInFlight: Promise<void> | null = null;
let searchIndexDirtySelfHealRound = runSearchIndexDirtyReconcileRound;

/** Replace the read-time round runner to observe outer single-flight behavior in tests. */
export function __setSearchIndexDirtySelfHealRoundForTest(
  round: typeof runSearchIndexDirtyReconcileRound | null
): void {
  searchIndexDirtySelfHealRound = round ?? runSearchIndexDirtyReconcileRound;
}

function searchIndexDirtyAutoReconcileNow(): number {
  return Date.now();
}

function searchIndexDirtyAutoReconcileInCooldown(): boolean {
  return searchIndexDirtyAutoReconcileNow() < searchIndexDirtyAutoReconcileRetryAfterMs;
}

async function runSelfHealAttempt(): Promise<void> {
  const dirtyCount = await countDirtySearchIndexScopes().catch(() => 0);
  if (dirtyCount === 0) {
    return;
  }
  try {
    await searchIndexDirtySelfHealRound({ maxDurationMs: 250, pageSize: 5 });
    searchIndexDirtyAutoReconcileRetryAfterMs = 0;
  } catch {
    searchIndexDirtyAutoReconcileRetryAfterMs =
      searchIndexDirtyAutoReconcileNow() + SEARCH_INDEX_DIRTY_AUTO_RECONCILE_FAILURE_COOLDOWN_MS;
  }
}

/**
 * Call once near the top of a search request handler, before running the
 * actual search. Fire-and-forget: returns `void` synchronously, never a
 * Promise, so it cannot be mistakenly awaited. If a self-heal attempt is
 * already in flight, or the cooldown after a recent failure has not
 * elapsed, this is a pure no-op. The search itself proceeds against
 * whatever the index currently has, same as any read between two periodic
 * sweep ticks -- this only accelerates convergence, it is never on the
 * critical path of the response.
 */
export function triggerSearchIndexDirtySelfHeal(): void {
  if (searchIndexDirtySelfHealInFlight || searchIndexDirtyAutoReconcileInCooldown()) {
    return;
  }
  // Every later search shares this repair, so the app that asked first must not end it by leaving.
  const attempt = withoutAppReadScope(runSelfHealAttempt).finally(() => {
    if (searchIndexDirtySelfHealInFlight === attempt) {
      searchIndexDirtySelfHealInFlight = null;
    }
  });
  searchIndexDirtySelfHealInFlight = attempt;
}

/** Test only: wait for the read-time self-heal round a search request started, so its index writes do not land in a later step. */
export async function settleSearchIndexSelfHealForTests(): Promise<void> {
  await searchIndexDirtySelfHealInFlight;
}
