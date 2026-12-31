// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed data-source seam for the dashboard read surfaces.
 *
 * Two implementations bind to this interface:
 *   - `liveDashboardDataSource` (this file) wraps the existing owner-token
 *     authenticated AS/RS clients. No behavior change vs. the previous
 *     direct calls — `/**` still talks to the configured
 *     reference server through the same code paths.
 *   - `sandboxDashboardDataSource` (under `/sandbox/_demo/`) adapts the
 *     deterministic mock dataset to the same shapes so the same dashboard
 *     feature views can render against fictional data without any owner
 *     auth.
 *
 * The seam is intentionally read-only. Mutation surfaces (sync now,
 * device-flow approval, run interaction responses) stay live-only and
 * are wired directly in the live page wrappers — sandbox pages do not
 * import the live action modules.
 *
 * Server-only: do not import from client components.
 */

import {
  type AppAccess,
  type DatasetSummary,
  type DeploymentDiagnostics,
  type ExploreTimelinePage,
  type GrantSummary,
  getDatasetSummary,
  getDeploymentDiagnostics,
  getGrantTimeline,
  getRunTimeline,
  getTraceTimeline,
  type ListQuery,
  type ListResponse,
  listConnectorSummaries,
  listExploreTimeline,
  listAppAccess,
  listGrants,
  listPendingApprovals,
  listRuns,
  listTraces,
  type PendingApproval,
  type RefConnectorIdentitySummariesResponse,
  type RefConnectorSummariesResponse,
  type RunSummary,
  refSearch,
  type TimelineEnvelope,
  type TraceSummary,
} from "./ref-client.ts";
import {
  aggregateRecordsByTime,
  type ConnectorManifest,
  type ConnectorOverview,
  type ExploreRecordBucketsResponse,
  getConnectorOverview,
  getRecord,
  getStreamMetadata,
  isHybridRetrievalAdvertised,
  isSemanticRetrievalAdvertised,
  listConnectorManifests,
  readConnectorManifests,
  listExploreRecordBuckets,
  listStreams,
  queryRecords,
  type RecordsPage,
  type SearchResultPage,
  type SearchScope,
  type StreamMetadata,
  type StreamRecord,
  type StreamSummary,
  searchRecordsHybrid,
  searchRecordsLexical,
  searchRecordsSemantic,
  type TimeBucketAggregate,
  type TimeBucketGranularity,
} from "./rs-client.ts";

export interface AppAccessDataSource {
  listAppAccess: () => Promise<ListResponse<AppAccess>>;
}

export const liveAppAccessDataSource: AppAccessDataSource = { listAppAccess };

export interface DashboardDataSource {
  /**
   * Time-bucket COUNT aggregate over one stream — the honest data source for the
   * over-time chart's bars. True per-bucket totals over the filtered, grant-scoped
   * corpus (NOT loaded entries).
   */
  aggregateRecordsByTime: (
    connectorId: string,
    stream: string,
    opts: {
      connectionId?: string | null;
      connectorInstanceId?: string | null;
      granularity: TimeBucketGranularity;
      groupByTime: string;
      timeZone?: string;
    }
  ) => Promise<TimeBucketAggregate>;
  getConnectorOverview: (connector: ConnectorManifest) => Promise<ConnectorOverview>;
  // ── Overview / deployment / approvals ──────────────────────────────────
  getDatasetSummary: () => Promise<DatasetSummary>;
  getDeploymentDiagnostics: () => Promise<DeploymentDiagnostics>;
  getGrantTimeline: (grantId: string) => Promise<TimelineEnvelope | null>;
  getRecord: (
    connectorId: string,
    stream: string,
    recordId: string,
    opts?: { connectorInstanceId?: string | null }
  ) => Promise<StreamRecord>;
  getRunTimeline: (runId: string) => Promise<TimelineEnvelope | null>;
  getStreamMetadata: (
    connectorId: string,
    stream: string,
    opts?: { connectorInstanceId?: string | null; signal?: AbortSignal }
  ) => Promise<StreamMetadata>;
  getTraceTimeline: (traceId: string) => Promise<TimelineEnvelope | null>;
  isHybridRetrievalAdvertised: () => Promise<boolean>;
  isSemanticRetrievalAdvertised: () => Promise<boolean>;
  readonly kind: "live" | "sandbox";
  listConnectorManifests: () => Promise<ConnectorManifest[]>;
  readConnectorManifests?: () => Promise<{ manifests: ConnectorManifest[]; unreadableConnectorIds: string[] }>;
  // ── Records ────────────────────────────────────────────────────────────
  /**
   * `profile: "identity_inventory"` (Fable ruling §8, R8.1) returns the
   * pinned identity + stream-membership field set instead of the full
   * summary. Omitting `profile` preserves the exact prior behavior.
   */
  listConnectorSummaries: {
    (options: {
      connectionRouteId?: string;
      cursor?: string;
      includeFleetHealth?: boolean;
      limit?: number;
      profile: "identity_inventory";
    }): Promise<RefConnectorIdentitySummariesResponse>;
    (options?: {
      connectionRouteId?: string;
      cursor?: string;
      includeFleetHealth?: boolean;
      limit?: number;
      profile?: undefined;
      /** See `ref-client.ts`'s `listConnectorSummaries` — Sources-page-only opt-in. */
      sourcesVisibility?: boolean;
    }): Promise<RefConnectorSummariesResponse>;
  };
  /**
   * Index-backed, single-call over-time bucket aggregate for the Explore chart —
   * the honest replacement for the per-(connection, stream) `aggregateRecordsByTime`
   * fan-out. Returns DENSE zero-filled calendar buckets plus an EXACT reachable
   * `extent.count` (count == reachability) over the SAME structural scope the feed
   * shows, so the bars reconcile with the list. `GET /_ref/explore/records/buckets`.
   */
  listExploreRecordBuckets: (opts: {
    connections?: readonly string[];
    streams?: readonly string[];
    excludeConnections?: readonly string[];
    excludeStreams?: readonly string[];
    since?: string | null;
    until?: string | null;
    granularity?: TimeBucketGranularity | "auto";
    timeZone?: string;
  }) => Promise<ExploreRecordBucketsResponse>;
  // ── Explore merged timeline (Phase 3) ─────────────────────────────────
  listExploreTimeline: (opts?: {
    timeZone?: string;
    /** Only records that contain these words, newest first. */
    words?: string;
    /** With `words` and `cursor`: go on searching for the rest of that screen. */
    fillScreen?: boolean;
    connectionIds?: readonly string[];
    cursor?: string | null;
    limit?: number;
    /**
     * REWIND: re-render page 1 pinned to `cursor`'s ORIGINAL snapshot so an
     * after-snapshot backfill can never displace an original page-1 row. Only
     * meaningful with `cursor` set. Used by the "Load more" accumulator for page 1.
     */
    rewindToFirstPage?: boolean;
    streams?: readonly string[];
    /**
     * EXCLUDE scope ("is not" facet / `-con:`/`-stream:`), applied server-side.
     * Mirrors the runtime client's `listExploreTimeline` in ref-client.ts — this
     * type had silently dropped these params, and it stayed typechecked because
     * every field here is optional.
     */
    excludeConnectionIds?: readonly string[];
    excludeStreams?: readonly string[];
    /**
     * Page the Upcoming (future) projection to exhaustion. When set, the request
     * pages ONLY the future set (the cursor carries the pinned snapshot + scope +
     * per-partition positions), so `cursor`/`rewind`/scope are not sent.
     */
    upcomingCursor?: string | null;
    /** Page-1 head size for the bounded Upcoming set, independent of `limit`. */
    upcomingLimit?: number;
    /**
     * The first cursor of the Upcoming trail the page-1 Upcoming head is shown with. The server refuses the page
     * (`invalid_cursor`) when that trail was read in another order, so the head and the trail never mix two orders.
     */
    upcomingTrailHead?: string | null;
    /**
     * Sort DIRECTION for the merged feed. "desc" (default) = newest-first;
     * "asc" = the `order=oldest` re-page (earliest record first, paging forward).
     */
    direction?: "asc" | "desc";
  }) => Promise<ExploreTimelinePage>;
  // ── Grants / runs / traces / timelines ─────────────────────────────────
  listGrants: (opts?: ListQuery) => Promise<ListResponse<GrantSummary>>;
  listPendingApprovals: () => Promise<ListResponse<PendingApproval>>;
  listRuns: (opts?: ListQuery) => Promise<ListResponse<RunSummary>>;
  listStreams: (connectorId: string) => Promise<StreamSummary[]>;
  listTraces: (opts?: ListQuery) => Promise<ListResponse<TraceSummary>>;
  queryRecords: (
    connectorId: string,
    stream: string,
    opts?: {
      connectionId?: string | null;
      connectorInstanceId?: string | null;
      cursor?: string;
      count?: "estimated" | "exact" | "none";
      /** Deadline for an optional read, including time spent in the resource server. */
      deadlineAt?: number;
      fields?: readonly string[];
      /** Read only these stored record keys within the selected connection. */
      recordKeys?: readonly string[];
      /** Exact-match field filters, sent as `filter[field]=value`. */
      filter?: Record<string, string>;
      limit?: number;
      order?: "asc" | "desc";
      /** Range filters on declared range fields, sent as `filter[field][op]=value`: a date window is `{ [field]: { gte, lt } }`. */
      range?: Record<string, { gt?: string; gte?: string; lt?: string; lte?: string }>;
      /** Ends the request when aborted, so a read nobody is waiting for any more stops using the source. */
      signal?: AbortSignal;
      /** Sort by this field (the stream's declared cursor field), ascending. */
      sort?: string;
      window?: "exact" | "none";
    }
  ) => Promise<RecordsPage>;
  // ── Search ─────────────────────────────────────────────────────────────
  refSearch: (query: string) => Promise<{
    object: "search_result";
    traces: TraceSummary[];
    grants: GrantSummary[];
    runs: RunSummary[];
    exact: { kind: "trace" | "grant" | "run"; id: string } | null;
  }>;
  searchRecordsHybrid: (
    query: string,
    opts?: { streams?: string[]; limit?: number; scope?: SearchScope }
  ) => Promise<SearchResultPage>;
  searchRecordsLexical: (
    query: string,
    opts?: { streams?: string[]; limit?: number; cursor?: string; scope?: SearchScope }
  ) => Promise<SearchResultPage>;
  searchRecordsSemantic: (
    query: string,
    opts?: { streams?: string[]; limit?: number; cursor?: string }
  ) => Promise<SearchResultPage>;
  supportsExploreTimelineDirection?: () => Promise<boolean>;
}

/**
 * Live data source. Plain pass-throughs to the existing owner-token
 * authenticated clients. There is intentionally no demo-mode flag here:
 * weakening this binding would weaken `/**` owner gating.
 */
export const liveDashboardDataSource: DashboardDataSource = {
  aggregateRecordsByTime,
  getConnectorOverview,
  getDatasetSummary,
  getDeploymentDiagnostics,
  getGrantTimeline,
  getRecord,
  getRunTimeline,
  getStreamMetadata,
  getTraceTimeline,
  isHybridRetrievalAdvertised,
  isSemanticRetrievalAdvertised,
  kind: "live",
  listConnectorManifests,
  readConnectorManifests,
  listConnectorSummaries,
  listExploreRecordBuckets,
  listExploreTimeline,
  listGrants,
  listPendingApprovals,
  listRuns,
  listStreams,
  listTraces,
  queryRecords: (connectorId, stream, opts) => queryRecords(connectorId, stream, { ...opts, browseText: !opts?.recordKeys }),
  refSearch,
  searchRecordsHybrid,
  searchRecordsLexical,
  searchRecordsSemantic,
  supportsExploreTimelineDirection: async () => process.env.PDPP_EXPLORE_TIMELINE_DIRECTION === "1",
};

export interface HistoryDataSource {
  listSyncHistory: typeof import("./ref-client.ts").listSyncHistory;
  listAppHistory: typeof import("./ref-client.ts").listAppHistory;
}
export const liveHistoryDataSource: HistoryDataSource = {
  listSyncHistory: (input) => import("./ref-client.ts").then(client => client.listSyncHistory(input)),
  listAppHistory: (input) => import("./ref-client.ts").then(client => client.listAppHistory(input)),
};
export function createHistoryPracticeDataSource(syncs: import("./ref-client.ts").SyncHistory, reads: import("./ref-client.ts").AppHistory): HistoryDataSource {
  return { listSyncHistory: async () => structuredClone(syncs), listAppHistory: async () => structuredClone(reads) };
}
