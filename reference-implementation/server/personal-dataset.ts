// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RefDatasetSummaryProjection } from "../operations/ref-dataset-summary/index.ts";
import type { RefDatasetSummaryStreamRow } from "../operations/ref-dataset-summary-streams/index.ts";
import {
  buildRecordVersionStatsEnvelope,
  listPersonRecordVersionGroundTruthForKeys,
  listRecordVersionGroundTruthStreams,
} from "./record-version-stats.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import {
  getPersonalRetainedSize,
  listPersonalRetainedSizeConnections,
  listPersonalRetainedSizeStreams,
  listPersonalRetainedSizeTop,
  listPersonalStoredFigures,
  rebuildPersonalRetainedSize,
  reconcilePersonalRetainedSize,
  type ReconcileOptions,
  type ReconcileResult,
  workBudget,
} from "./retained-size-read-model.ts";
import { type PersonScope, requirePersonScope } from "./person-scope.ts";
import { createRequestConnectorInstanceStore } from "./request-store-factories.ts";
import type { RefDatasetReads } from "./routes/ref-dataset.ts";

/** Streams one refresh step recomputes before it hands control back: a request never waits on a whole account. */
const REFRESH_STEP_STREAMS = 16;

/**
 * What one run of the job may do before it stops: streams measured plus connections seeded, and time. A run that
 * has spent it leaves the rest dirty or cold and ends; the next request starts the job again and carries on.
 */
const REFRESH_RUN_UNITS = 512;
const REFRESH_RUN_MILLISECONDS = 20_000;

/**
 * One refresh job per person at a time, however many pages ask for it. This map lives in memory and is lost when
 * the process restarts; that is safe, because what is left to do is stored: dirty rows and cold connections.
 */
const refreshing = new Map<string, Promise<ReconcileResult>>();
const lastFailure = new Map<string, string>();

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runRefresh(scope: PersonScope, options: ReconcileOptions): Promise<ReconcileResult> {
  const total: ReconcileResult = { connections: 0, streams: 0 };
  if (options.limit !== undefined) {
    // One bounded step of the stated size: the caller sees how much work is left and asks again.
    return await reconcilePersonalRetainedSize(scope, options);
  }
  const budget = options.budget ?? workBudget({ milliseconds: REFRESH_RUN_MILLISECONDS, units: REFRESH_RUN_UNITS });
  await yieldToEventLoop();
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: Each step finishes before the next, so the job stays bounded.
    const step = await reconcilePersonalRetainedSize(scope, { ...options, budget, limit: REFRESH_STEP_STREAMS });
    total.streams += step.streams;
    total.connections += step.connections;
    if (!step.residual) {
      return total;
    }
    // Work is left, but this run is over: its budget is spent, or no step published anything because a write
    // keeps getting there first. The page stays stale and the next request starts the job again.
    if (budget.exhausted() || (step.streams === 0 && step.connections === 0)) {
      return { ...total, residual: 1 };
    }
    // biome-ignore lint/performance/noAwaitInLoops: The pause is between steps.
    await yieldToEventLoop();
  }
}

type StoredRow = Record<string, unknown>;

function earliest(values: readonly (string | null)[]): string | null {
  return values.reduce<string | null>((best, value) => (value && (!best || value < best) ? value : best), null);
}

function latest(values: readonly (string | null)[]): string | null {
  return values.reduce<string | null>((best, value) => (value && (!best || value > best) ? value : best), null);
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const num = (value: unknown): number => Number(value ?? 0);
const flagged = (value: unknown): boolean => Number(value ?? 0) !== 0;
const sum = (rows: readonly StoredRow[], field: string): number => rows.reduce((total, row) => total + num(row[field]), 0);

/** The person's stream figures, one row per connector and stream, merged over the person's connections. */
function mergeStreams(rows: readonly StoredRow[], computedAt: string | null): RefDatasetSummaryStreamRow[] {
  const groups = new Map<string, StoredRow[]>();
  for (const row of rows) {
    if (num(row.record_count) <= 0) {
      continue;
    }
    const key = `${String(row.connector_id)}\u0000${String(row.stream)}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()]
    .map((group) => ({
      computed_at: computedAt,
      connector_id: String(group[0]?.connector_id),
      consent_time_field: text(group.find((row) => text(row.consent_time_field))?.consent_time_field),
      dirty_record_time_bounds: group.some((row) => flagged(row.bounds_dirty)),
      earliest_ingested_at: earliest(group.map((row) => text(row.earliest_ingested_at))),
      earliest_record_time: earliest(group.map((row) => text(row.earliest_record_time))),
      latest_ingested_at: latest(group.map((row) => text(row.latest_ingested_at))),
      latest_record_time: latest(group.map((row) => text(row.latest_record_time))),
      record_count: sum(group, "record_count"),
      record_json_bytes: sum(group, "current_record_json_bytes"),
      stream: String(group[0]?.stream),
    }))
    .sort((a, b) => a.connector_id.localeCompare(b.connector_id) || a.stream.localeCompare(b.stream));
}

export type PersonalDatasetReads = Omit<RefDatasetReads, "refreshStoredFigures"> & {
  /** Bring the person's stored figures up to date. Concurrent callers join the one running job. */
  refreshStoredFigures: (options?: ReconcileOptions) => Promise<ReconcileResult>;
};

export function personalDatasetReads(
  scope: PersonScope,
  deps: Pick<RefDatasetReads, "createRequestAbortSignal" | "createRequestConnectorInstanceStore">
): PersonalDatasetReads {
  const { personId: subjectId } = requirePersonScope(scope);
  const retained = () => getPersonalRetainedSize(subjectId);
  const listConnections = (filters: Parameters<typeof listPersonalRetainedSizeConnections>[1]) =>
    listPersonalRetainedSizeConnections(subjectId, filters);
  const listStreams = (filters: Parameters<typeof listPersonalRetainedSizeStreams>[1]) =>
    listPersonalRetainedSizeStreams(subjectId, filters);

  function refreshStoredFigures(options: ReconcileOptions = {}): Promise<ReconcileResult> {
    const running = refreshing.get(subjectId);
    if (running) {
      return running;
    }
    const job = runRefresh(scope, options)
      .then((result) => {
        lastFailure.delete(subjectId);
        return result;
      })
      .catch((err: unknown) => {
        lastFailure.set(subjectId, err instanceof Error ? err.message.slice(0, 240) : "refresh failed");
        throw err;
      })
      .finally(() => refreshing.delete(subjectId));
    refreshing.set(subjectId, job);
    return job;
  }

  /** The person's figures as they are stored; no record is read. */
  async function stored() {
    const figures = await listPersonalStoredFigures(scope);
    const computedAt = latest(figures.connections.map((row) => text(row.computed_at)));
    const streams = mergeStreams(figures.streams, computedAt);
    // The same test the refresh pass uses to pick its rows, so whatever it would visit makes the page stale and
    // starts the automatic refresh; the stored size stays on screen until the pass publishes a new one.
    const behind = figures.cold || figures.pending;
    return { behind, computedAt, connections: figures.connections, streams };
  }

  async function projection(): Promise<RefDatasetSummaryProjection> {
    const { behind, computedAt, connections, streams } = await stored();
    const totals = new Map<string, number>();
    for (const row of streams) {
      totals.set(row.connector_id, (totals.get(row.connector_id) ?? 0) + row.record_count);
    }
    const running = refreshing.has(subjectId);
    return {
      counts: {
        connector_count: totals.size,
        record_count: streams.reduce((total, row) => total + row.record_count, 0),
        stream_count: streams.length,
      },
      ingested_time_bounds: {
        earliest: earliest(streams.map((row) => row.earliest_ingested_at)),
        latest: latest(streams.map((row) => row.latest_ingested_at)),
      },
      metadata: {
        computed_at: computedAt,
        last_error: lastFailure.get(subjectId) ?? null,
        rebuild_status: running ? "running" : "idle",
        source_high_watermark: null,
        stale_since: null,
        // Figures still being brought up to date, or never computed, are not fresh.
        state: behind || running ? "stale" : "fresh",
      },
      record_time_bounds: {
        earliest: earliest(streams.map((row) => row.earliest_record_time)),
        latest: latest(streams.map((row) => row.latest_record_time)),
      },
      retained_bytes: {
        // Storage used is what the disk holds: each blob the person stored, once. The per-stream and
        // per-connection figures count a blob once for each record that binds it, so they may add up to more.
        blob_bytes: sum(connections, "blob_owned_bytes"),
        record_changes_json_bytes: sum(connections, "record_history_json_bytes"),
        record_json_bytes: sum(connections, "current_record_json_bytes"),
        record_rejection_payload_bytes: sum(connections, "record_rejection_payload_bytes"),
      },
      top_connector_candidates: [...totals].map(([connector_id, record_count]) => ({ connector_id, record_count })),
    };
  }

  return {
    ...deps,
    ownsConnection: async (id) => Boolean(await createRequestConnectorInstanceStore().getForOwner(id, subjectId)),
    buildRecordVersionStatsEnvelope: (params, context) => buildRecordVersionStatsEnvelope(params, {
      ...context,
      getProjection: retained,
      listGroundTruthForKeys: (params) => listPersonRecordVersionGroundTruthForKeys(scope, params),
      listGroundTruthStreams: (filters) => listRecordVersionGroundTruthStreams(scope, filters),
      listStreams,
    }),
    getDatasetSummaryProjection: projection,
    getRetainedSize: retained,
    isPostgresStorageBackend,
    listRetainedSizeConnections: listConnections,
    listRetainedSizeStreams: listStreams,
    listRetainedSizeTop: (filters) => listPersonalRetainedSizeTop(subjectId, filters),
    listStreamProjections: async ({ connectorId }) =>
      (await stored()).streams.filter((row) => !connectorId || row.connector_id === connectorId),
    rebuildRetainedSize: async () => {
      const total = await rebuildPersonalRetainedSize(subjectId);
      // The rebuild recounts; the time bounds are then brought up to date by the same job as any other refresh.
      await refreshStoredFigures();
      return total;
    },
    reconcileDirtyDatasetSummaryRecordTimeBounds: async () => {
      // The same per-person job as every other refresh: a second pass beside it could publish old sums. A call that
      // arrives while an automatic run is going joins that run instead of starting its own bounded step, so it waits
      // for the run's own bound (REFRESH_RUN_MILLISECONDS and REFRESH_RUN_UNITS) and reports that run's counts.
      const result = await refreshStoredFigures({ limit: 256 });
      return { deferred: 0, reconciled: result.streams, residual: result.residual ?? 0 };
    },
    reconcileDirtyRetainedSize: async () => ({ ...(await refreshStoredFigures()) }),
    refreshStoredFigures,
  };
}
