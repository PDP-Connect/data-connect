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
// Every read here is the signed-in person's own: `MountRefDatasetContext.forPerson`
// hands each route that person's reads, and the summary, size and top answers
// are built from that person's rows on both databases. No install-wide total
// is read.

import {
  executeRefDatasetSummary,
  type RefDatasetSummaryProjection,
} from "../../operations/ref-dataset-summary/index.ts";
import {
  executeRefDatasetSummaryStreams,
  type RefDatasetSummaryStreamRow,
  type RefDatasetSummaryStreamsDependencies,
} from "../../operations/ref-dataset-summary-streams/index.ts";
import { ownPersonScope, type PersonScope } from "../person-scope.ts";
import type { ReadAuthority } from "../read-authority.ts";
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

interface RetainedSizeTotalRow {
  readonly computed_at: string | null;
  readonly dirty: boolean | number | null;
  readonly metadata?: unknown;
}

interface RetainedSizeTopRow {
  readonly dirty?: boolean | number | null;
  readonly metadata?: unknown;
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

  // The person's own summary: counts, bytes and time bounds from their rows.
  getDatasetSummaryProjection: () => Promise<RefDatasetSummaryProjection>;

  // The person's own retained-size total, summed over their connections.
  getRetainedSize: () => Promise<RetainedSizeTotalRow & Record<string, unknown>>;

  isPostgresStorageBackend: () => boolean;
  listRetainedSizeConnections: (options: { connectorInstanceId?: string }) => Promise<unknown[]>;
  listRetainedSizeStreams: (options: {
    connectorId?: string;
    connectorInstanceId?: string;
    stream?: string;
  }) => Promise<unknown[]>;
  listRetainedSizeTop: (options: { scope: string; measure: string; limit?: unknown }) => Promise<RetainedSizeTopRow[]>;
  listStreamProjections: (options: { connectorId?: string | null }) => Promise<RefDatasetSummaryStreamRow[]>;
  rebuildRetainedSize: () => Promise<unknown>;
  reconcileDirtyDatasetSummaryRecordTimeBounds: (
    deps: unknown,
    options: { signal: AbortSignal }
  ) => Promise<{ reconciled: number; deferred: number; residual: number }>;
  reconcileDirtyRetainedSize: () => Promise<{ streams?: number } & Record<string, unknown>>;
  // Brings the person's stored figures up to date, a bounded step at a time. Callers share the one running job.
  refreshStoredFigures: () => Promise<unknown>;
}

export interface MountRefDatasetContext {
  readonly forPerson: (scope: PersonScope) => RefDatasetReads;
  readonly handleError: (res: unknown, err: unknown) => void;
  readonly pdppError: PdppErrorFn;
  readonly requireOwnerSession: MiddlewareHandler;
  readonly requireReadAuthority: MiddlewareHandler;
}

// The summary is always the person's own projection; the operation's live
// readers are never used, so they fail loudly if a route ever reaches them.
function summaryFromProjection(getProjection: () => Promise<RefDatasetSummaryProjection>) {
  const notLive = (): never => {
    throw new Error("the dataset summary comes from the person's projection");
  };
  return executeRefDatasetSummary({
    getCounts: notLive,
    getIngestedTimeBounds: notLive,
    getProjection,
    getRecordTimeBounds: notLive,
    getRetainedBytes: notLive,
    listTopConnectorCandidates: notLive,
  });
}

function projectionNeedsReconcile(projection: RefDatasetSummaryProjection): boolean {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const state = projection.metadata.state;
  return state === "stale" || state === "failed";
}

// A stale projection is served as it is stored, and its refresh is started in the background: one job per
// person, so concurrent opens share it, and the page says while it runs. A failed refresh is not started again
// until the cooldown has passed.
async function buildAutoReconciledRetainedSizeProjection(
  ctx: RefDatasetReads,
  subjectId: string
): Promise<RefDatasetSummaryProjection> {
  const before = await ctx.getDatasetSummaryProjection();
  if (
    !projectionNeedsReconcile(before) ||
    retainedSizeAutoReconcileNow() < (retainedSizeAutoReconcileRetryAfterMs.get(subjectId) ?? 0)
  ) {
    return before;
  }

  ctx.refreshStoredFigures().then(
    () => retainedSizeAutoReconcileRetryAfterMs.delete(subjectId),
    () =>
      retainedSizeAutoReconcileRetryAfterMs.set(
        subjectId,
        retainedSizeAutoReconcileNow() + RETAINED_SIZE_AUTO_RECONCILE_FAILURE_COOLDOWN_MS
      )
  );
  return await ctx.getDatasetSummaryProjection();
}

// Adapts the person's projection to the summary-streams operation contract.
function buildDatasetSummaryStreamsDeps(ctx: RefDatasetReads): RefDatasetSummaryStreamsDependencies {
  return {
    getProjectionMetadata: async () => (await ctx.getDatasetSummaryProjection()).metadata,
    listStreams: ({ connectorId }) => ctx.listStreamProjections({ connectorId }),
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
        const scope = ownPersonScope(req);
        const dataset = ctx.forPerson(scope);
        res.json(await summaryFromProjection(() => buildAutoReconciledRetainedSizeProjection(dataset, scope.personId)));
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
        const dataset = ctx.forPerson(ownPersonScope(req));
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
      try {
        const dataset = ctx.forPerson(ownPersonScope(req));
        await dataset.rebuildRetainedSize();
        res.json(await summaryFromProjection(() => dataset.getDatasetSummaryProjection()));
      } catch (err) {
        ctx.handleError(res, err);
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
      const dataset = ctx.forPerson(ownPersonScope(req));
      const requestAbort = dataset.createRequestAbortSignal(req, "dataset summary reconcile request closed");
      try {
        let result: { reconciled: number; deferred: number; residual: number };
        if (dataset.isPostgresStorageBackend()) {
          const reconciled = await dataset.reconcileDirtyRetainedSize();
          result = { deferred: 0, reconciled: reconciled.streams ?? 0, residual: Number(reconciled.residual ?? 0) };
        } else {
          result = await dataset.reconcileDirtyDatasetSummaryRecordTimeBounds({}, { signal: requestAbort.signal });
        }
        res.json({
          deferred: result.deferred,
          object: "dataset_summary_reconcile",
          reconciled: result.reconciled,
          residual: result.residual,
          summary: await summaryFromProjection(() => dataset.getDatasetSummaryProjection()),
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
        const dataset = ctx.forPerson(ownPersonScope(req));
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
          rows = [await dataset.getRetainedSize()];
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
        const global = await dataset.getRetainedSize();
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
        const dataset = ctx.forPerson(ownPersonScope(req));
        const scope = typeof req.query.scope === "string" && req.query.scope ? req.query.scope : "connection";
        const measure =
          typeof req.query.measure === "string" && req.query.measure ? req.query.measure : "total_retained_bytes";
        const rows = await dataset.listRetainedSizeTop({
          limit: req.query.limit,
          measure,
          scope,
        });
        const global = await dataset.getRetainedSize();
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
        const dataset = ctx.forPerson(ownPersonScope(req));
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
        const dataset = ctx.forPerson(ownPersonScope(req));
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
        const dataset = ctx.forPerson(ownPersonScope(req));
        const result = await dataset.reconcileDirtyRetainedSize();
        const projection = await dataset.getRetainedSize();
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
