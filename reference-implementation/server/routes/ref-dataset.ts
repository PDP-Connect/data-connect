// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the reference-only `/_ref/dataset/*` and
// `/_ref/records/version-stats` routes.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§2.3). Each `mount...`
// function registers one route at the same point in registration order
// where `server/index.js` previously registered it inline. Owner-session
// posture, query-string parsing, response envelopes, error handling,
// request-abort wiring, and the Postgres/SQLite backend bifurcation are
// unchanged.
//
// `buildDatasetSummaryDeps` and `buildRetainedSizeProjection` are moved
// here from the `buildAsApp` closure in `server/index.js` because all
// call sites are within this route family. All substrate reads they
// depend on flow in through `MountRefDatasetContext`.

import {
  executeRefDatasetSummary,
  type RefDatasetSummaryDependencies,
  type RefDatasetSummaryProjection,
  type RefDatasetSummaryProjectionMetadata,
  type RefDatasetSummaryProjectionState,
  type RefDatasetSummaryRebuildStatus,
} from "../../operations/ref-dataset-summary/index.ts";
import {
  executeRefDatasetSummaryStreams,
  type RefDatasetSummaryStreamRow,
  type RefDatasetSummaryStreamsDependencies,
} from "../../operations/ref-dataset-summary-streams/index.ts";
import { ownDataOwner, type ReadAuthority } from "../read-authority.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

// Express-shaped surface, structurally typed to avoid pulling in the
// transport's `.js` ambient types. Matches the pattern established in
// `server/routes/ref-spine-timelines.ts`.

interface RouteRequest {
  readonly readAuthority?: ReadAuthority;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

// Minimal substrate row shapes. Full Postgres/SQLite column sets have
// additional fields; these capture only what the route handlers reference.

interface RetainedSizeGlobalRow {
  readonly blob_bytes: number | string | null;
  readonly computed_at: string | null;
  readonly current_record_json_bytes: number | string | null;
  readonly dirty: boolean | number | null;
  readonly metadata?: {
    readonly state?: string | null;
    readonly stale_since?: string | null;
    readonly rebuild_status?: string | null;
    readonly last_error?: string | null;
    readonly source_high_watermark?: string | null;
  } | null;
  readonly record_count: number | string | null;
  readonly record_history_json_bytes: number | string | null;
}

interface RetainedSizeConnectionRow {
  readonly connector_id: string | null | undefined;
  readonly connector_instance_id: string | null | undefined;
  readonly record_count: number | string | null;
}

interface RetainedSizeStreamRow {
  readonly computed_at: string | null;
  readonly connector_id: string | null | undefined;
  readonly current_record_json_bytes: number | string | null;
  readonly dirty: boolean | number | null;
  readonly record_count: number | string | null;
  readonly stream: string | null | undefined;
}

interface RetainedSizeTopRow {
  readonly dirty?: boolean | number | null;
  readonly metadata?: unknown;
}

interface DatasetRecordsAggregate {
  readonly connector_count: number;
  readonly earliest_ingested_at: string | null;
  readonly latest_ingested_at: string | null;
  readonly record_count: number;
  readonly record_json_bytes: number;
  readonly stream_count: number;
}

const RETAINED_SIZE_AUTO_RECONCILE_FAILURE_COOLDOWN_MS = 30_000;

// One cooldown per person: another person's failed reconcile must not hold this person's back.
const retainedSizeAutoReconcileRetryAfterMs = new Map<string, number>();
let retainedSizeAutoReconcileNow = () => Date.now();

export function __resetRetainedSizeAutoReconcileThrottleForTest(): void {
  retainedSizeAutoReconcileRetryAfterMs.clear();
  retainedSizeAutoReconcileNow = () => Date.now();
}

export function __setRetainedSizeAutoReconcileNowForTest(now: () => number): void {
  retainedSizeAutoReconcileNow = now;
}

export interface RefDatasetReads {
  // record-version-stats.js
  buildRecordVersionStatsEnvelope: (
    params: {
      connectorInstanceId: string | null;
      stream: string | null;
      risk: string | null;
      limit: unknown;
    },
    deps: { connectorInstanceStore: unknown }
  ) => Promise<unknown>;
  createRequestAbortSignal: (req: unknown, message: string) => { signal: AbortSignal; cleanup: () => void };
  createRequestConnectorInstanceStore: () => unknown;
  ownsConnection: (id: string) => Promise<boolean>;

  // dataset-summary-read-model.js
  ensureDatasetSummaryProjectionHealthy: (deps: unknown) => Promise<unknown>;
  getDatasetBlobBytes: () => Promise<number>;
  getDatasetRecordChangesBytes: () => Promise<number>;

  // records.js substrate reads
  getDatasetRecordsAggregate: () => Promise<DatasetRecordsAggregate>;
  getDatasetRecordTimeBounds: () => Promise<{ earliest: string | null; latest: string | null }>;
  getDatasetSummaryProjection: () => RefDatasetSummaryProjection | Promise<RefDatasetSummaryProjection>;
  getDatasetSummaryStreamRecordTimeBounds: (
    connectorId: string,
    stream: string,
    consentTimeField: unknown
  ) => Promise<{ earliest: string | null; latest: string | null }>;

  // retained-size-read-model.js
  getRetainedSizeGlobal: () => Promise<RetainedSizeGlobalRow>;

  isPostgresStorageBackend: () => boolean;
  listDatasetSummaryStreamProjectionSeeds: () => Promise<unknown>;
  listDatasetTopConnectorCandidates: () => Promise<Array<{ connector_id: string; record_count: number }>>;
  listRetainedSizeConnections: (options: { connectorInstanceId?: string }) => Promise<RetainedSizeConnectionRow[]>;
  listRetainedSizeStreams: (options: {
    connectorId?: string;
    connectorInstanceId?: string;
    stream?: string;
  }) => Promise<RetainedSizeStreamRow[]>;
  listRetainedSizeTop: (options: { scope: string; measure: string; limit?: unknown }) => Promise<RetainedSizeTopRow[]>;
  listStreamProjections: (options: { connectorId?: string | null }) => Promise<RefDatasetSummaryStreamRow[]>;
  rebuildDatasetSummaryProjection: (deps: unknown, options: { signal: AbortSignal }) => Promise<unknown>;
  rebuildRetainedSize: () => Promise<unknown>;
  reconcileDirtyDatasetSummaryRecordTimeBounds: (
    deps: {
      getStreamRecordTimeBounds: (
        connectorId: string,
        stream: string,
        consentTimeField: unknown
      ) => Promise<{ earliest: string | null; latest: string | null }>;
    },
    options: { signal: AbortSignal }
  ) => Promise<{ reconciled: number; deferred: number; residual: number }>;
  reconcileDirtyRetainedSize: () => Promise<{ streams?: number } & Record<string, unknown>>;
}

export interface MountRefDatasetContext {
  readonly forPerson: (subjectId: string) => RefDatasetReads;
  readonly handleError: (res: unknown, err: unknown) => void;
  readonly pdppError: PdppErrorFn;
  readonly requireOwnerSession: MiddlewareHandler;
  readonly requireReadAuthority: MiddlewareHandler;
}

// Moved from the `buildAsApp` closure in `server/index.js`. Assembles the
// deps bag for `executeRefDatasetSummary`; all substrate reads flow through
// `ctx`. The `streamSeeds` flag forwards the optional
// `listStreamProjectionSeeds` dep used by the SQLite rebuild path.
function buildDatasetSummaryDeps(
  ctx: RefDatasetReads,
  aggregate: () => Promise<DatasetRecordsAggregate>,
  options: {
    projection?: (() => Promise<RefDatasetSummaryProjection | null>) | (() => RefDatasetSummaryProjection | null);
    streamSeeds?: boolean;
  } = {}
): RefDatasetSummaryDependencies & { listStreamProjectionSeeds?: () => unknown } {
  // `exactOptionalPropertyTypes` forbids `getProjection: undefined` even in
  // an object literal — the optional property must be absent, not set to
  // `undefined`. Conditionally spread it only when provided.
  const baseDeps = {
    getCounts: async () => {
      const agg = await aggregate();
      return {
        connector_count: agg.connector_count,
        record_count: agg.record_count,
        stream_count: agg.stream_count,
      };
    },
    getIngestedTimeBounds: async () => {
      const agg = await aggregate();
      return {
        earliest: agg.earliest_ingested_at,
        latest: agg.latest_ingested_at,
      };
    },
    getRecordTimeBounds: () => ctx.getDatasetRecordTimeBounds(),
    getRetainedBytes: async () => {
      const [agg, recordChangesJsonBytes, blobBytes] = await Promise.all([
        aggregate(),
        ctx.getDatasetRecordChangesBytes(),
        ctx.getDatasetBlobBytes(),
      ]);
      return {
        blob_bytes: blobBytes,
        record_changes_json_bytes: recordChangesJsonBytes,
        record_json_bytes: agg.record_json_bytes,
      };
    },
    listTopConnectorCandidates: () => ctx.listDatasetTopConnectorCandidates(),
  };
  const deps: RefDatasetSummaryDependencies & { listStreamProjectionSeeds?: () => unknown } =
    options.projection === undefined ? baseDeps : { ...baseDeps, getProjection: options.projection };
  if (options.streamSeeds === true) {
    deps.listStreamProjectionSeeds = () => ctx.listDatasetSummaryStreamProjectionSeeds();
  }
  return deps;
}

// The one place the retained-size global row becomes projection metadata. A
// row that was never computed (`computed_at` null) holds no count, so it is
// never "fresh": it is "rebuilding" while a rebuild is running, else "stale".
// A stored "failed" or "rebuilding" state is left as it is.
function retainedGlobalProjectionMetadata(global: RetainedSizeGlobalRow): RefDatasetSummaryProjectionMetadata {
  const rebuildStatus = (global.metadata?.rebuild_status ?? "idle") as RefDatasetSummaryRebuildStatus;
  let state = (global.metadata?.state || (global.dirty ? "stale" : "fresh")) as RefDatasetSummaryProjectionState;
  if (state === "fresh" && !global.computed_at) {
    state = rebuildStatus === "running" ? "rebuilding" : "stale";
  }
  return {
    computed_at: global.computed_at ?? null,
    last_error: global.metadata?.last_error ?? null,
    rebuild_status: rebuildStatus,
    source_high_watermark: global.metadata?.source_high_watermark ?? null,
    stale_since: global.metadata?.stale_since ?? null,
    state,
  };
}

// Moved from the `buildAsApp` closure in `server/index.js`. Builds the
// Postgres-backed retained-size projection that `executeRefDatasetSummary`
// consumes when `isPostgresStorageBackend()` is true. All substrate reads
// flow through `ctx`.
async function buildRetainedSizeProjection(ctx: RefDatasetReads): Promise<RefDatasetSummaryProjection> {
  const [global, connections, streams] = await Promise.all([
    ctx.getRetainedSizeGlobal(),
    ctx.listRetainedSizeConnections({}),
    ctx.listRetainedSizeStreams({}),
  ]);
  const metadata = retainedGlobalProjectionMetadata(global);
  return {
    counts: {
      connector_count: connections.length,
      record_count: Number(global.record_count ?? 0),
      stream_count: streams.length,
    },
    ingested_time_bounds: { earliest: null, latest: null },
    metadata,
    record_time_bounds: { earliest: null, latest: null },
    retained_bytes: {
      blob_bytes: Number(global.blob_bytes ?? 0),
      record_changes_json_bytes: Number(global.record_history_json_bytes ?? 0),
      record_json_bytes: Number(global.current_record_json_bytes ?? 0),
    },
    top_connector_candidates: [...connections]
      .sort((a, b) => {
        const byCount = Number(b.record_count ?? 0) - Number(a.record_count ?? 0);
        if (byCount !== 0) {
          return byCount;
        }
        return String(a.connector_instance_id ?? "").localeCompare(String(b.connector_instance_id ?? ""));
      })
      .slice(0, 8)
      .map((row) => ({
        connector_id: row.connector_id ?? "",
        record_count: Number(row.record_count ?? 0),
      })),
  };
}

// SQLite counterpart to `buildAutoReconciledRetainedSizeProjection` below.
// The dataset-summary read model owns its own cooldown/failure-cap state
// (`ensureDatasetSummaryProjectionHealthy` in dataset-summary-read-model.ts);
// this adapter only wires the read path's already-built dependency bag
// (including `listStreamProjectionSeeds`, required for a rebuild to
// populate the per-stream table) into that call.
async function buildAutoHealedDatasetSummaryProjection(
  ctx: RefDatasetReads,
  aggregate: () => Promise<DatasetRecordsAggregate>
): Promise<RefDatasetSummaryProjection> {
  const deps = buildDatasetSummaryDeps(ctx, aggregate, { streamSeeds: true });
  const healed = await ctx.ensureDatasetSummaryProjectionHealthy(deps);
  return healed as RefDatasetSummaryProjection;
}

function retainedProjectionNeedsReconcile(projection: RefDatasetSummaryProjection): boolean {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const state = projection.metadata.state;
  return state === "stale" || state === "failed";
}

async function buildAutoReconciledRetainedSizeProjection(
  ctx: RefDatasetReads,
  subjectId: string
): Promise<RefDatasetSummaryProjection> {
  const before = await buildRetainedSizeProjection(ctx);
  if (
    !retainedProjectionNeedsReconcile(before) ||
    retainedSizeAutoReconcileNow() < (retainedSizeAutoReconcileRetryAfterMs.get(subjectId) ?? 0)
  ) {
    return before;
  }

  try {
    await ctx.reconcileDirtyRetainedSize();
    retainedSizeAutoReconcileRetryAfterMs.delete(subjectId);
    return await buildRetainedSizeProjection(ctx);
  } catch {
    retainedSizeAutoReconcileRetryAfterMs.set(
      subjectId,
      retainedSizeAutoReconcileNow() + RETAINED_SIZE_AUTO_RECONCILE_FAILURE_COOLDOWN_MS
    );
    return before;
  }
}

// Adapts the two retained-size read models to the one summary-streams
// operation contract. Keeping the paired row and metadata reads together
// makes the backend choice explicit without mixing it into HTTP handling.
function buildDatasetSummaryStreamsDeps(ctx: RefDatasetReads): RefDatasetSummaryStreamsDependencies {
  return {
    getProjectionMetadata: async () => {
      if (ctx.isPostgresStorageBackend()) {
        const global = await ctx.getRetainedSizeGlobal();
        return retainedGlobalProjectionMetadata(global);
      }
      return (await ctx.getDatasetSummaryProjection()).metadata;
    },
    listStreams: async ({ connectorId }) => {
      if (ctx.isPostgresStorageBackend()) {
        // `connector_id` is the public route filter — it MUST be
        // forwarded as `connectorId`, NOT `connectorInstanceId`.
        // The retained_size_stream Postgres table carries both
        // columns; we filter on `connector_id` to match the SQLite
        // `dataset_summary_stream_projection` filter semantics.
        const rows = await ctx.listRetainedSizeStreams(connectorId === null ? {} : { connectorId });
        return rows.map((row) => ({
          computed_at: row.computed_at ?? null,
          connector_id: String(row.connector_id ?? ""),
          consent_time_field: null,
          dirty_record_time_bounds: Boolean(row.dirty),
          earliest_ingested_at: null,
          earliest_record_time: null,
          latest_ingested_at: null,
          latest_record_time: null,
          record_count: Number(row.record_count ?? 0),
          record_json_bytes: Number(row.current_record_json_bytes ?? 0),
          stream: String(row.stream ?? ""),
        }));
      }
      return ctx.listStreamProjections({ connectorId });
    },
  };
}

export function mountRefDatasetSummary(app: AppLike, ctx: MountRefDatasetContext): void {
  app.get(
    "/_ref/dataset/summary",
    { contract: "refDatasetSummary" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const subjectId = ownDataOwner(req);
        const dataset = ctx.forPerson(subjectId);
        // Cache the records aggregate so `record_count` and `*_ingested_at`
        // come from the same SQL snapshot — the operation calls `getCounts`
        // and `getIngestedTimeBounds` independently, but the previous native
        // helper used one aggregate row for both.
        let cachedAggregate: DatasetRecordsAggregate | null = null;
        const aggregate = async () => {
          if (cachedAggregate === null) {
            cachedAggregate = await dataset.getDatasetRecordsAggregate();
          }
          return cachedAggregate;
        };
        const summary = await executeRefDatasetSummary(
          buildDatasetSummaryDeps(dataset, aggregate, {
            projection: dataset.isPostgresStorageBackend()
              ? () => buildAutoReconciledRetainedSizeProjection(dataset, subjectId)
              : () => buildAutoHealedDatasetSummaryProjection(dataset, aggregate),
          })
        );
        res.json(summary);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefDatasetSummaryStreams(app: AppLike, ctx: MountRefDatasetContext): void {
  app.get(
    "/_ref/dataset/summary/streams",
    { contract: "refDatasetSummaryStreams" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const dataset = ctx.forPerson(ownDataOwner(req));
        const connectorIdFilter =
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          typeof req.query?.connector_id === "string" && req.query.connector_id.trim()
            ? req.query.connector_id.trim()
            : null;
        const envelope = await executeRefDatasetSummaryStreams(
          { connector_id: connectorIdFilter },
          buildDatasetSummaryStreamsDeps(dataset)
        );
        res.json(envelope);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefDatasetSummaryRebuild(app: AppLike, ctx: MountRefDatasetContext): void {
  app.post(
    "/_ref/dataset/summary/rebuild",
    { contract: "refDatasetSummaryRebuild" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const dataset = ctx.forPerson(ownDataOwner(req));
      const requestAbort = dataset.createRequestAbortSignal(req, "dataset summary rebuild request closed");
      try {
        let cachedAggregate: DatasetRecordsAggregate | null = null;
        const aggregate = async () => {
          if (cachedAggregate === null) {
            cachedAggregate = await dataset.getDatasetRecordsAggregate();
          }
          return cachedAggregate;
        };
        if (dataset.isPostgresStorageBackend()) {
          await dataset.rebuildRetainedSize();
          const summary = await executeRefDatasetSummary(
            buildDatasetSummaryDeps(dataset, aggregate, {
              projection: () => buildRetainedSizeProjection(dataset),
            })
          );
          res.json(summary);
          return;
        }
        const projection = await dataset.rebuildDatasetSummaryProjection(
          { ...buildDatasetSummaryDeps(dataset, aggregate, { streamSeeds: true }) },
          { signal: requestAbort.signal }
        );
        const summary = await executeRefDatasetSummary({
          getCounts: () => {
            throw new Error("dataset summary rebuild response must use projection");
          },
          getIngestedTimeBounds: () => {
            throw new Error("dataset summary rebuild response must use projection");
          },
          getProjection: () => projection as RefDatasetSummaryProjection,
          getRecordTimeBounds: () => {
            throw new Error("dataset summary rebuild response must use projection");
          },
          getRetainedBytes: () => {
            throw new Error("dataset summary rebuild response must use projection");
          },
          listTopConnectorCandidates: () => {
            throw new Error("dataset summary rebuild response must use projection");
          },
        });
        res.json(summary);
      } catch (err) {
        ctx.handleError(res, err);
      } finally {
        requestAbort.cleanup();
      }
    }
  );
}

export function mountRefDatasetSummaryReconcile(app: AppLike, ctx: MountRefDatasetContext): void {
  app.post(
    "/_ref/dataset/summary/reconcile",
    { contract: "refDatasetSummaryReconcile" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const dataset = ctx.forPerson(ownDataOwner(req));
      const requestAbort = dataset.createRequestAbortSignal(req, "dataset summary reconcile request closed");
      try {
        if (dataset.isPostgresStorageBackend()) {
          const result = await dataset.reconcileDirtyRetainedSize();
          const summary = await executeRefDatasetSummary(
            buildDatasetSummaryDeps(
              dataset,
              () => {
                throw new Error("dataset summary reconcile response must use retained-size projection");
              },
              { projection: () => buildRetainedSizeProjection(dataset) }
            )
          );
          res.json({
            deferred: 0,
            object: "dataset_summary_reconcile",
            reconciled: result.streams ?? 0,
            residual: 0,
            summary,
          });
          return;
        }
        const result = await dataset.reconcileDirtyDatasetSummaryRecordTimeBounds(
          {
            getStreamRecordTimeBounds: (connectorId, stream, consentTimeField) =>
              dataset.getDatasetSummaryStreamRecordTimeBounds(connectorId, stream, consentTimeField),
          },
          { signal: requestAbort.signal }
        );
        const summary = await executeRefDatasetSummary({
          getCounts: () => {
            throw new Error("dataset summary reconcile response must use projection");
          },
          getIngestedTimeBounds: () => {
            throw new Error("dataset summary reconcile response must use projection");
          },
          getProjection: () => dataset.getDatasetSummaryProjection(),
          getRecordTimeBounds: () => {
            throw new Error("dataset summary reconcile response must use projection");
          },
          getRetainedBytes: () => {
            throw new Error("dataset summary reconcile response must use projection");
          },
          listTopConnectorCandidates: () => {
            throw new Error("dataset summary reconcile response must use projection");
          },
        });
        res.json({
          deferred: result.deferred,
          object: "dataset_summary_reconcile",
          reconciled: result.reconciled,
          residual: result.residual,
          summary,
        });
      } catch (err) {
        ctx.handleError(res, err);
      } finally {
        requestAbort.cleanup();
      }
    }
  );
}

export function mountRefDatasetSize(app: AppLike, ctx: MountRefDatasetContext): void {
  app.get(
    "/_ref/dataset/size",
    { contract: "refDatasetSize" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const dataset = ctx.forPerson(ownDataOwner(req));
        const grain = typeof req.query.grain === "string" && req.query.grain ? req.query.grain : "global";
        if (!["global", "connection", "stream"].includes(grain)) {
          throw Object.assign(new Error(`unsupported retained-size grain '${grain}'`), {
            code: "invalid_request",
          });
        }
        const connectorInstanceId =
          typeof req.query.connector_instance_id === "string" ? req.query.connector_instance_id : undefined;
        const stream = typeof req.query.stream === "string" ? req.query.stream : undefined;
        let rows: unknown[];
        if (grain === "global") {
          rows = [await dataset.getRetainedSizeGlobal()];
        } else if (grain === "connection") {
          // exactOptionalPropertyTypes: only pass connectorInstanceId when defined
          rows = await dataset.listRetainedSizeConnections(
            connectorInstanceId === undefined ? {} : { connectorInstanceId }
          );
        } else {
          rows = await dataset.listRetainedSizeStreams({
            ...(connectorInstanceId !== undefined && { connectorInstanceId }),
            ...(stream !== undefined && { stream }),
          });
        }
        const global = await dataset.getRetainedSizeGlobal();
        res.json({
          grain,
          object: "ref_dataset_size",
          projection: {
            computed_at: global.computed_at,
            dirty: global.dirty,
            metadata: global.metadata,
          },
          rows,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefDatasetTop(app: AppLike, ctx: MountRefDatasetContext): void {
  app.get(
    "/_ref/dataset/top",
    { contract: "refDatasetTop" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const dataset = ctx.forPerson(ownDataOwner(req));
        const scope = typeof req.query.scope === "string" && req.query.scope ? req.query.scope : "connection";
        const measure =
          typeof req.query.measure === "string" && req.query.measure ? req.query.measure : "total_retained_bytes";
        const rows = await dataset.listRetainedSizeTop({
          limit: req.query.limit,
          measure,
          scope,
        });
        const global = await dataset.getRetainedSizeGlobal();
        res.json({
          measure,
          object: "ref_dataset_top",
          projection: {
            computed_at: global.computed_at,
            dirty: Boolean(global.dirty ?? rows.some((row) => row.dirty)),
            metadata: rows[0]?.metadata ?? global.metadata,
          },
          rows,
          scope,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefRecordsVersionStats(app: AppLike, ctx: MountRefDatasetContext): void {
  app.get(
    "/_ref/records/version-stats",
    { contract: "refRecordsVersionStats" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const dataset = ctx.forPerson(ownDataOwner(req));
        const connectorInstanceId =
          typeof req.query.connector_instance_id === "string" && req.query.connector_instance_id.trim()
            ? req.query.connector_instance_id.trim()
            : null;
        if (connectorInstanceId && !(await dataset.ownsConnection(connectorInstanceId))) {
          ctx.pdppError(res, 404, "connector_instance_not_found", "Connection not found");
          return;
        }
        const stream = typeof req.query.stream === "string" && req.query.stream.trim() ? req.query.stream.trim() : null;
        const risk = typeof req.query.risk === "string" && req.query.risk.trim() ? req.query.risk.trim() : null;
        const envelope = await dataset.buildRecordVersionStatsEnvelope(
          { connectorInstanceId, limit: req.query.limit, risk, stream },
          { connectorInstanceStore: dataset.createRequestConnectorInstanceStore() }
        );
        res.json(envelope);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefDatasetSizeRebuild(app: AppLike, ctx: MountRefDatasetContext): void {
  app.post(
    "/_ref/dataset/size/rebuild",
    { contract: "refDatasetSizeRebuild" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const dataset = ctx.forPerson(ownDataOwner(req));
        const projection = await dataset.rebuildRetainedSize();
        res.json({ object: "ref_dataset_size_rebuild", projection });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefDatasetSizeReconcile(app: AppLike, ctx: MountRefDatasetContext): void {
  app.post(
    "/_ref/dataset/size/reconcile",
    { contract: "refDatasetSizeReconcile" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const dataset = ctx.forPerson(ownDataOwner(req));
        const result = await dataset.reconcileDirtyRetainedSize();
        const projection = await dataset.getRetainedSizeGlobal();
        res.json({
          object: "ref_dataset_size_reconcile",
          ...result,
          projection,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}
