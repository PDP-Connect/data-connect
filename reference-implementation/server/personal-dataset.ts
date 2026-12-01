// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RefDatasetSummaryProjection } from "../operations/ref-dataset-summary/index.ts";
import {
  buildRecordVersionStatsEnvelope,
  listRecordVersionGroundTruthStreams,
} from "./record-version-stats.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { getDatasetBlobBytes, listDatasetSummaryStreamProjectionSeeds } from "./records.ts";
import {
  getPersonalRetainedSize,
  listPersonalRetainedSizeConnections,
  listPersonalRetainedSizeStreams,
  listPersonalRetainedSizeTop,
  rebuildPersonalRetainedSize,
  reconcilePersonalRetainedSize,
  reconcilePersonalRetainedSizeBatch,
} from "./retained-size-read-model.ts";
import { createRequestConnectorInstanceStore } from "./request-store-factories.ts";
import type { RefDatasetReads } from "./routes/ref-dataset.ts";

type Seeds = ReturnType<typeof listDatasetSummaryStreamProjectionSeeds>;

function bounds(
  rows: Seeds,
  field: "ingested_at" | "record_time"
): { earliest: string | null; latest: string | null } {
  let earliest: string | null = null;
  let latest: string | null = null;
  for (const row of rows) {
    const from = row[`earliest_${field}`];
    const to = row[`latest_${field}`];
    if (from && (!earliest || from < earliest)) {
      earliest = from;
    }
    if (to && (!latest || to > latest)) {
      latest = to;
    }
  }
  return { earliest, latest };
}

export function personalDatasetReads(
  subjectId: string,
  deps: Pick<RefDatasetReads, "createRequestAbortSignal" | "createRequestConnectorInstanceStore">
): RefDatasetReads {
  const seeds = () => listDatasetSummaryStreamProjectionSeeds(subjectId);
  const retained = () => getPersonalRetainedSize(subjectId);
  const rebuild = () => rebuildPersonalRetainedSize(subjectId);
  const reconcile = () => reconcilePersonalRetainedSize(subjectId);
  const listConnections = (filters: Parameters<typeof listPersonalRetainedSizeConnections>[1]) =>
    listPersonalRetainedSizeConnections(subjectId, filters);
  const listStreams = (filters: Parameters<typeof listPersonalRetainedSizeStreams>[1]) =>
    listPersonalRetainedSizeStreams(subjectId, filters);

  async function projection(): Promise<RefDatasetSummaryProjection> {
    const rows = seeds();
    const size = await retained();
    const ingested = bounds(rows, "ingested_at");
    const totals = new Map<string, number>();
    for (const row of rows) {
      totals.set(row.connector_id, (totals.get(row.connector_id) ?? 0) + row.record_count);
    }
    return {
      counts: {
        connector_count: totals.size,
        record_count: rows.reduce((sum, row) => sum + row.record_count, 0),
        stream_count: rows.length,
      },
      ingested_time_bounds: ingested,
      metadata: {
        computed_at: size.computed_at,
        last_error: null,
        rebuild_status: "idle",
        source_high_watermark: null,
        stale_since: null,
        state: size.dirty ? "stale" : "fresh",
      },
      record_time_bounds: bounds(rows, "record_time"),
      retained_bytes: {
        blob_bytes: await getDatasetBlobBytes(subjectId),
        record_changes_json_bytes: size.record_history_json_bytes,
        record_json_bytes: rows.reduce((sum, row) => sum + row.record_json_bytes, 0),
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
      listGroundTruthStreams: (filters) => listRecordVersionGroundTruthStreams({ ...filters, subjectId }),
      listStreams,
    }),
    ensureDatasetSummaryProjectionHealthy: projection,
    getDatasetBlobBytes: () => Promise.resolve(getDatasetBlobBytes(subjectId)),
    getDatasetRecordChangesBytes: async () => (await retained()).record_history_json_bytes,
    getDatasetRecordsAggregate: async () => {
      const snapshot = await projection();
      return {
        ...snapshot.counts,
        earliest_ingested_at: snapshot.ingested_time_bounds.earliest,
        latest_ingested_at: snapshot.ingested_time_bounds.latest,
        record_json_bytes: snapshot.retained_bytes.record_json_bytes,
      };
    },
    getDatasetRecordTimeBounds: () => Promise.resolve(bounds(seeds(), "record_time")),
    getDatasetSummaryProjection: projection,
    getDatasetSummaryStreamRecordTimeBounds: (id, stream) => Promise.resolve(bounds(
      seeds().filter((row) => row.connector_id === id && row.stream === stream),
      "record_time"
    )),
    getRetainedSizeGlobal: retained,
    isPostgresStorageBackend,
    listDatasetSummaryStreamProjectionSeeds: () => Promise.resolve(seeds()),
    listDatasetTopConnectorCandidates: async () => (await projection()).top_connector_candidates,
    listRetainedSizeConnections: listConnections,
    listRetainedSizeStreams: listStreams,
    listRetainedSizeTop: (filters) => listPersonalRetainedSizeTop(subjectId, filters),
    listStreamProjections: async ({ connectorId }) => {
      const size = await retained();
      return seeds().filter((row) => !connectorId || row.connector_id === connectorId).map((row) => ({
        ...row,
        computed_at: size.computed_at,
        dirty_record_time_bounds: false,
      }));
    },
    rebuildDatasetSummaryProjection: async () => {
      await rebuild();
      return projection();
    },
    rebuildRetainedSize: rebuild,
    reconcileDirtyDatasetSummaryRecordTimeBounds: () => Promise.resolve(reconcilePersonalRetainedSizeBatch(subjectId, 256)),
    reconcileDirtyRetainedSize: reconcile,
  };
}
