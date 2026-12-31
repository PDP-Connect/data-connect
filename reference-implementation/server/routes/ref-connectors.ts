// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the reference-only `/_ref/connectors`,
// `/_ref/connections`, and `/_ref/connector-instances` route family —
// connector-summary list/detail, schedule read, connection list/detail, connection
// display-name PATCH, and the run-now / schedule put / pause / resume /
// delete action routes.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§2.4). Each `mount...`
// function registers one route at the same point in registration order
// where `server/index.js` previously registered it inline. Owner-session
// posture, contract metadata, response envelopes, status codes, error
// mapping, owner-subject namespace resolution, and the
// `onScheduleMutation` callback are unchanged.
//
// `projectRefConnection`, `sendRefConnectionDetail`, `resolveRefConnectorNamespace`,
// and `resolveRefConnectionNamespace` move here from the `buildAsApp`
// closure in `server/index.js` because all call sites are within this
// route family. Namespace resolution still flows through the host-supplied
// `resolveOwnerConnectorNamespace` so the substrate lookup stays a single
// implementation.

import type { BrowserProfilePurger, BrowserProfilePurgeResult } from "../browser-profile-purge.ts";
import { ConnectionFileUploadError } from "../connection-file-uploads.ts";
import {
  executeRefConnectorScheduleGet,
  RefConnectorScheduleGetNotFoundError,
} from "../../operations/ref-connector-schedule-get/index.ts";
import {
  executeRefConnectorDetail,
  RefConnectorDetailNotFoundError,
} from "../../operations/ref-connectors-detail/index.ts";
import {
  executeRefConnectorsList,
  type RefConnectorsListIdentityItem,
  type RefConnectorsListItem,
  type RefConnectorsListPage,
  type RefConnectorsListRetainedCountItem,
  type RefConnectorsRuntimeStatus,
} from "../../operations/ref-connectors-list/index.ts";
import {
  type ConnectorSummaryPageProfile,
  type ConnectorSummaryPageRequest,
  CONNECTOR_SUMMARY_CURSOR_MAX_LENGTH,
  ConnectorSummaryPageRequestError,
  parseConnectorSummaryPageRequest,
} from "../../operations/ref-connectors-list/pagination.ts";
import type { RunAdmission } from "../../runtime/controller.ts";
import { measureContinuation, type WireRequest } from "../continuation-budget.ts";
import { type PersonScope, ownPersonScope } from "../person-scope.ts";
import type { OwnerGapReader } from "../ref-control.ts";
import { ownDataOwner, type ReadAuthority } from "../read-authority.ts";
import { foreignConnectionAsUnknown, READABLE_CONNECTION_STATUSES } from "../stores/connector-instance-store.ts";
import type { FleetHealthVerdict } from "../fleet-health.ts";
import type { CredentialStateChange } from "../stores/connector-instance-credential-store.ts";
import {
  getDefaultConnectorDetailGapStore,
  type createPostgresConnectorDetailGapStore,
  OWNER_RETRY_REQUEUE_REASONS,
} from "../stores/connector-detail-gap-store.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";
import { assertRemoteControlSupported } from "./_route-contract.ts";

// Express-shaped surface, structurally typed to avoid pulling in the
// transport's `.js` ambient types. Matches the pattern established in
// `server/routes/ref-dataset.ts`.

interface RouteRequest {
  readonly body?: unknown;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
  /** The request as received on the wire; absent when a handler is called without a transport. */
  readonly raw?: WireRequest;
  /** Attached by `requireReadAuthority`; names whose data this request may read. */
  readonly readAuthority?: ReadAuthority;
}

interface RouteResponse {
  end: () => unknown;
  getHeader: (name: string) => string | number | string[] | undefined;
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  delete: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  patch: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  put: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

// Minimal connector-instance shape this adapter projects. The substrate
// store carries additional fields; these are the ones the projection
// reads.
interface ConnectorInstanceRow {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly createdAt?: string | null;
  readonly displayName?: string | null;
  readonly ownerSubjectId?: string | null;
  readonly revokedAt?: string | null;
  readonly sourceBinding?: unknown;
  readonly sourceKind?: string | null;
  readonly status?: string | null;
  readonly updatedAt?: string | null;
}

interface ScheduleRow {
  readonly connector_instance_id?: string | null;
}

// Capability-shaped namespace bag — the host resolver returns at least
// these fields. Other resolver-only fields pass through opaquely.
interface ConnectorNamespace {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly status?: string;
}

interface ConnectorInstanceTombstoneRow {
  readonly connectorId: string;
  readonly ownerSubjectId: string;
}

interface ConnectorInstanceStore {
  get: (connectorInstanceId: string) => Promise<ConnectorInstanceRow | null> | ConnectorInstanceRow | null;
  getTombstoneByConnectionId?: (
    connectorInstanceId: string
  ) => Promise<ConnectorInstanceTombstoneRow | null> | ConnectorInstanceTombstoneRow | null;
  listByOwner: (ownerSubjectId: string) => Promise<ConnectorInstanceRow[]> | ConnectorInstanceRow[];
  setDisplayName: (
    connectorInstanceId: string,
    options: { ownerSubjectId: string; displayName: string; updatedAt: string }
  ) => Promise<ConnectorInstanceRow>;
}

interface ScheduleUpsertResult {
  readonly policy_warning?: unknown;
  readonly schedule: unknown;
}

interface TraceContext {
  readonly request_id: string;
  readonly scenario_id: string;
  readonly trace_id: string;
}

// Connection-scoped soft-flip result returned by the shared store
// `updateStatus` primitive. Both the owner-session revoke and reactivate
// routes reuse the same primitive — no new destructive
// semantic is introduced here.
interface RevokedInstance {
  readonly connectorInstanceId?: string | null;
  readonly revokedAt?: string | null;
  readonly status?: string | null;
}

// Non-secret deletion summary returned by the shared store `deleteConnection`
// cascade (counts + stable ids only). Identical to the shape the owner-agent
// bearer delete route surfaces.
interface ConnectionDeleteSummary {
  readonly connection_id: string;
  readonly connector_id: string;
  readonly deleted_record_count: number;
  readonly deleted_stream_count: number;
  readonly device_refs_cleared: number;
  readonly schedule_deleted: boolean;
  readonly source_kind: string;
}

interface OwnerNamespaceOptions {
  readonly allowDefaultAccount?: boolean;
  readonly allowStatuses?: readonly string[];
  readonly connectorInstanceId?: string | null;
  readonly ownerSubjectId?: string;
}

export interface MountRefConnectorsContext {
  canonicalConnectorKey: (value: string | null | undefined) => string | null;
  // Lets the owner's deleted default account for one connector come back, as a
  // new connection. Called only by the explicit owner connector-run route.
  clearDefaultAccountTombstone?: (input: { connectorId: string; ownerSubjectId: string }) => Promise<boolean> | boolean;
  createRequestConnectorInstanceStore: () => ConnectorInstanceStore;
  createTraceContext: (input?: { scenarioId?: string }) => TraceContext;
  // Connection-scoped destructive delete primitive — the SAME cascade the
  // owner-agent bearer delete route delegates to. Resolves + verifies owner
  // ownership BEFORE any mutation, refuses an active run with the existing
  // typed error, purges exactly one connection's source-of-truth
  // records + state, and returns the non-secret deletion summary. Wired with the
  // same injected `purge` phases the bearer route receives so the console path
  // cannot diverge from the agent path.
  deleteConnection: (
    connectorInstanceId: string,
    options: { ownerSubjectId: string; now?: string | undefined; onlyIfEmpty?: boolean }
  ) => Promise<ConnectionDeleteSummary>;
  deleteSchedule: (connectorId: string, options: { connectorInstanceId?: string | null }) => Promise<boolean>;
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;
  ensureRequestId: (res: RouteResponse) => string;
  getConnectorDetail: (connectorId: string, options: { readonly scope?: PersonScope; readonly ownerGaps?: OwnerGapReader }) => Promise<Record<string, unknown> | null>;
  getConnectorSummaryForRoute: (
    routeId: string,
    options?: { readonly scope?: PersonScope; readonly profile?: ConnectorSummaryPageProfile; readonly ownerGaps?: OwnerGapReader }
  ) => Promise<unknown | null> | unknown | null;
  getFleetHealthVerdict: (scope: PersonScope) => Promise<FleetHealthVerdict> | FleetHealthVerdict;
  getRuntimeStatus: () => RefConnectorsRuntimeStatus;
  getSchedule: (connectorId: string, options: { connectorInstanceId?: string | null }) => Promise<unknown> | unknown;
  handleError: (res: unknown, err: unknown) => void;
  invalidateConnectorSummariesCache?: () => void;
  listConnectorSummaryPage?: (
    scope: PersonScope,
    request: ConnectorSummaryPageRequest,
    ownerGaps?: OwnerGapReader
  ) =>
    | Promise<{
        readonly data: readonly unknown[];
        readonly fleet_health?: unknown;
        readonly has_more: boolean;
        readonly next_cursor: string | null;
      }>
    | {
        readonly data: readonly unknown[];
        readonly fleet_health?: unknown;
        readonly has_more: boolean;
        readonly next_cursor: string | null;
      };
  listSchedules: () => Promise<ScheduleRow[]> | ScheduleRow[];
  // Marks the maintained connector-summary read-model evidence for exactly one
  // connection dirty after a cookie-authed `/_ref` mutation (run / schedule /
  // rename / revoke / reactivate / delete). Injected (not imported) to match the
  // optional `invalidateConnectorSummariesCache` above; awaited at each call
  // site so ordering is explicit, best-effort, and a no-op until the read model
  // is warmed.
  markConnectorSummaryEvidenceDirty?: (input: { connectorInstanceId: string; reason?: string }) => Promise<void> | void;
  now?: () => string;
  onScheduleMutation?: () => Promise<unknown> | unknown;
  parkSearchIndexDirtyScope?: (key: { connectorInstanceId: string; stream: string }) => Promise<boolean>;
  pdppError: PdppErrorFn;
  // Post-commit browser-profile purge for delete and revoke
  // (server/browser-profile-purge.ts). Never throws; its result is reported in
  // the response and the audit event.
  purgeBrowserProfile?: BrowserProfilePurger;
  rearmSearchIndexDirtyScope?: (key: { connectorInstanceId: string; stream: string }) => Promise<boolean>;
  /** Gives one source that holds records but is still marked as in set-up its real state. Does nothing to any other. */
  restoreDraftWithHistory?: (connectorInstanceId: string) => Promise<unknown>;
  requireOwnerSession: MiddlewareHandler;
  /** Owner-only gap reads for the person this request signed in as. */
  ownerGapReader?: (req: RouteRequest) => OwnerGapReader;
  requireReadAuthority: MiddlewareHandler;
  resolveOwnerConnectorNamespace: (
    req: unknown,
    connectorId: string | null,
    options?: OwnerNamespaceOptions
  ) => Promise<ConnectorNamespace>;
  resolveRegisteredConnectorManifest: (connectorId: string) => Promise<unknown>;
  resolveSingleConnectorIdQueryValue: (raw: unknown) => string | null;
  // Optional. Called by `mountRefConnectionRun` BEFORE the normal run
  // resolution, for a "collection" (default; owner-launched browser sessions)
  // or "setup" (the console's "Sync now" button, per `sources/actions.ts`)
  // run admission. When the target connectorInstanceId is owned by
  // `ownerSubjectId`, currently `paused`, AND its `source_binding.kind ===
  // 'historical_archive'`, this resumes the connection (the same guarded
  // status flip `ref-connection-resume.ts` uses) so the run below proceeds
  // against an `active` row instead of 400ing. A no-op (resolves to `false`)
  // for every other case — active/draft/revoked targets, or a paused row of
  // any other binding kind — so the existing draft-row browser-enrollment run
  // admission (`runAdmission: "browser_enrollment"`, which allows `draft` and
  // never reaches this hook) and every other run-now call site are
  // unaffected.
  resumeHistoricalArchiveConnectionIfPaused?: (input: {
    connectorInstanceId: string;
    ownerSubjectId: string;
  }) => Promise<boolean>;
  prepareManualImportRun?: (
    scope: PersonScope,
    input: {
      connectionId: string;
      setId?: string | undefined;
    }
  ) => Promise<{ runId: string; start: boolean } | null>;
  undoManualImportRun?: (scope: PersonScope, connectionId: string, runId: string) => Promise<void>;
  runNow: (
    connectorId: string,
    options: {
      connectorInstanceId?: string | null;
      continueHistory?: boolean;
      force?: boolean;
      fullRefresh?: boolean;
      standaloneImport?: boolean;
      sourceFileUploadId?: string;
      runAdmission?: RunAdmission;
      runId?: string;
      resources?: Readonly<Record<string, readonly string[]>>;
    }
  ) => Promise<unknown>;
  setReferenceTraceId: (res: RouteResponse, traceId: string) => void;
  resetConnectionState?: (input: { connectorInstanceId: string; ownerSubjectId: string }) => Promise<unknown>;
  setScheduleEnabled: (
    connectorId: string,
    enabled: boolean,
    options: { connectorInstanceId?: string | null }
  ) => Promise<unknown>;
  // Connection-scoped soft-flip primitive — the SAME store `updateStatus`
  // method the owner-agent bearer revoke and reactivate routes use. A revoke
  // also revokes that instance's stored credential; other transitions leave it
  // unchanged. The namespace is owner-verified before this is called. Reactivate passes
  // `{ status: 'active', revokedAt: null }` to clear the revoke stamp.
  updateConnectorInstanceStatus: (
    connectorInstanceId: string,
    options:
      | {
          status: "revoked";
          updatedAt: string;
          revokedAt: string;
          sourceBindingPatch: { revocation_reason: "owner_revoked" };
          credentialStateChange: CredentialStateChange;
        }
      | { status: "active"; updatedAt: string; revokedAt: null }
  ) => Promise<RevokedInstance> | RevokedInstance;
  upsertSchedule: (
    connectorId: string,
    input: unknown,
    options: { connectorInstanceId?: string | null }
  ) => Promise<ScheduleUpsertResult>;
}

// Moved from the `buildAsApp` closure in `server/index.js`. Owner subject
// resolution stays a host concern (the `ownerAuth` module owns the
// `req.ownerSession` shape); namespace resolution flows through
// `ctx.resolveOwnerConnectorNamespace` so the substrate lookup remains a
// single implementation.
function resolveRefConnectorNamespace(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  connectorId: string
): Promise<ConnectorNamespace> {
  return ctx.resolveOwnerConnectorNamespace(req, connectorId, {
    ownerSubjectId: ownDataOwner(req),
  });
}

// Another person's connection answers exactly as an id nobody has, so a
// request cannot learn which ids exist. The store's own message for an
// unknown id is the one reused here.
async function resolveRefConnectionNamespace(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  connectorInstanceId: string,
  options: { allowStatuses?: readonly string[] } = {}
): Promise<ConnectorNamespace> {
  try {
    return await ctx.resolveOwnerConnectorNamespace(req, null, {
      allowDefaultAccount: false,
      connectorInstanceId,
      ownerSubjectId: ownDataOwner(req),
      ...(options.allowStatuses ? { allowStatuses: options.allowStatuses } : {}),
    });
  } catch (err) {
    throw foreignConnectionAsUnknown(err, connectorInstanceId);
  }
}

// Moved from the `buildAsApp` closure in `server/index.js`. Owner-facing
// projection of a connector instance; the second argument lets list and
// PATCH callers attach the matching schedule from a pre-fetched map.
// The third argument canonicalizes connector_id at the response boundary
// so URL-shaped registry IDs never appear in owner-facing API responses
// even if the storage row pre-dates the canonical-key migration.
function projectRefConnection(
  instance: ConnectorInstanceRow,
  schedulesByInstanceId: ReadonlyMap<string, unknown> = new Map(),
  canonicalizeConnectorId: (id: string) => string | null = (id) => id
): Record<string, unknown> {
  return {
    connector_id: canonicalizeConnectorId(instance.connectorId) ?? instance.connectorId,
    connector_instance_id: instance.connectorInstanceId,
    created_at: instance.createdAt,
    display_name: instance.displayName,
    object: "ref_connection",
    revoked_at: instance.revokedAt,
    schedule: schedulesByInstanceId.get(instance.connectorInstanceId) || null,
    source_binding: instance.sourceBinding,
    source_kind: instance.sourceKind,
    status: instance.status,
    updated_at: instance.updatedAt,
  };
}

function connectorIdMatchesFilter(
  ctx: MountRefConnectorsContext,
  instance: ConnectorInstanceRow,
  connectorId: string | null
): boolean {
  if (!connectorId) {
    return true;
  }
  return (ctx.canonicalConnectorKey(instance.connectorId) ?? instance.connectorId) === connectorId;
}

// Moved from the `buildAsApp` closure in `server/index.js`. Both the
// canonical `/_ref/connections/:id` route and the legacy
// `/_ref/connector-instances/:id` alias delegate here; behaviour
// (namespace resolution, store read, schedule lookup, projection) is
// identical between them.
async function sendRefConnectionDetail(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  res: RouteResponse,
  connectorInstanceId: string
): Promise<void> {
  const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
  const store = ctx.createRequestConnectorInstanceStore();
  const instance = await store.get(namespace.connectorInstanceId);
  const schedule = await ctx.getSchedule(namespace.connectorId, {
    connectorInstanceId: namespace.connectorInstanceId,
  });
  const schedulesByInstanceId = new Map<string, unknown>(schedule ? [[namespace.connectorInstanceId, schedule]] : []);
  // Fall back to the namespace bag (which carries `connectorInstanceId`
  // and `connectorId`) when the store has no row — the previous inline
  // implementation did the same, so the deprecated alias route keeps
  // returning a projection rather than 404'ing.
  const source = instance ?? (namespace as unknown as ConnectorInstanceRow);
  res.json(projectRefConnection(source, schedulesByInstanceId, (id) => ctx.canonicalConnectorKey(id)));
}

// ─── Connector summary list / detail ────────────────────────────────────

// Reference-only connector-summary list. Envelope assembly lives in the
// canonical `ref.connectors.list` operation; this route owns owner auth,
// response writing, and dependency wiring (the substrate read still lives
// in `server/ref-control.ts`). Despite the historical route name, list items
// are configured connection summaries, not addable catalog connectors.
async function sendConnectionScopedConnectorSummary(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  res: RouteResponse,
  scope: PersonScope
): Promise<boolean> {
  const connectionSelector = ctx.resolveSingleConnectorIdQueryValue(req.query.connection);
  if (!connectionSelector) {
    return false;
  }
  if (req.query.limit !== undefined || req.query.cursor !== undefined || req.query.connector_id !== undefined) {
    throw new ConnectorSummaryPageRequestError(
      req.query.limit === undefined ? "cursor" : "limit",
      "limit, cursor, and connector_id are available only on the unscoped connector-summary list"
    );
  }
  const rawProfile = req.query.profile;
  if (rawProfile !== undefined && rawProfile !== "identity_inventory" && rawProfile !== "retained_count_summary") {
    throw new ConnectorSummaryPageRequestError(
      "profile",
      "profile must be one of: identity_inventory, retained_count_summary"
    );
  }
  const profile = rawProfile as ConnectorSummaryPageProfile | undefined;
  const envelope = await executeRefConnectorsList({
    getRuntimeStatus: ctx.getRuntimeStatus,
    listConnectorSummaries: async () => {
      let summary: unknown;
      if (profile === "identity_inventory") {
        summary = await ctx.getConnectorSummaryForRoute(connectionSelector, { scope, profile });
      } else if (profile === "retained_count_summary") {
        summary = await ctx.getConnectorSummaryForRoute(connectionSelector, { scope, profile });
      } else {
        summary = await ctx.getConnectorSummaryForRoute(connectionSelector, { scope, ...(ctx.ownerGapReader ? { ownerGaps: ctx.ownerGapReader(req) } : {}) });
      }
      if (summary === null || summary === undefined) {
        return [];
      }
      if (profile === "identity_inventory") {
        return [summary as RefConnectorsListIdentityItem];
      }
      if (profile === "retained_count_summary") {
        return [summary as RefConnectorsListRetainedCountItem];
      }
      return [summary as RefConnectorsListItem];
    },
  });
  res.json(envelope);
  return true;
}

export function mountRefConnectorsList(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connectors",
    { contract: "refListConnectors" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const scope = ownPersonScope(req);
        // No route-owned barrier call here (Sol P1.2): `listConnectorSummaries`/
        // `getConnectorSummaryForRoute` below always run their own barrier
        // internally via `loadConnectorSummaryProjectionDeps` — scoped to the
        // resolved connection when a selector is present, complete otherwise.
        // A route-owned call here was a genuinely redundant, always-UNSCOPED
        // second barrier pass ahead of a caller that may only need a scoped
        // one, defeating the whole point of scoping.
        //
        // Optional connection selector. When present, the route projects only
        // the resolved connection (records subpages resolve one connection and
        // must not hydrate every connector); when absent it lists every
        // configured connection exactly as before. The scoped read goes through
        // the same per-connection projection (`ref-control.ts`), so a
        // single-connection summary cannot diverge from its entry in the list.
        if (await sendConnectionScopedConnectorSummary(ctx, req, res, scope)) {
          return;
        }
        // Terminal-gate revision (2026-07-29): the unparameterized compat
        // response was an inherently fleet-N read (a "complete" response
        // cannot also be constant-query) — the gate rejected disguising that
        // cost rather than removing it. `limit` is now REQUIRED; a bare GET
        // fails explicitly instead of silently falling through to a
        // fleet-wide read. Every backend/ops caller (the CLI's `ref
        // connectors list`) has been migrated to page-follow this bounded
        // route to completion. The console frontend is migrating in a
        // separate branch; both integrate atomically before deploy.
        if (req.query.limit === undefined) {
          ctx.pdppError(
            res,
            400,
            "invalid_request",
            "limit is required: GET /_ref/connectors no longer returns an unbounded fleet-wide response. Supply limit (and cursor to continue) to page through connections.",
            "limit"
          );
          return;
        }
        // Non-null: `parseConnectorSummaryPageRequest` returns null only when
        // none of limit/cursor/connector_id are present, and `limit` is
        // already confirmed present above. A repeated `connector_id` SET
        // scope canonicalizes each member through the SAME boundary rule the
        // single-id filter already uses (`ctx.canonicalConnectorKey`,
        // falling back to the raw id when it is not a known URL-shaped
        // registry id — mirrors `canonicalizeConnectorId` in
        // `routes/rs-mutation.ts`).
        const pageRequest = parseConnectorSummaryPageRequest(
          req.query,
          scope.personId,
          (id) => ctx.canonicalConnectorKey(id) ?? id
        ) as ConnectorSummaryPageRequest;
        const { listConnectorSummaryPage } = ctx;
        if (!listConnectorSummaryPage) {
          throw new Error("Connector summary page capability is not configured.");
        }
        // Refuse before reading a page when the next request could not be sent
        // back: the client repeats this whole request plus a cursor. An
        // unmeasurable request throws, so no cursor is ever issued unchecked.
        const budget = measureContinuation({ cursorMaxLength: CONNECTOR_SUMMARY_CURSOR_MAX_LENGTH, request: req.raw });
        if (!budget.fits) {
          throw new ConnectorSummaryPageRequestError(
            "cursor",
            `this request is too large to page: its target takes ${budget.targetBytes} bytes and its headers ${budget.headerBytes} bytes, and the next page needs up to ${budget.reserveBytes} more for the cursor, against a header limit of ${budget.limit} bytes. Shorten the connector_id list or the request headers (cookies, for example), or omit connector_id and filter the full list.`
          );
        }
        const envelope = await executeRefConnectorsList({
          getRuntimeStatus: ctx.getRuntimeStatus,
          listConnectorSummaries: () => [],
          listConnectorSummariesPage: () =>
            listConnectorSummaryPage(scope, pageRequest, ctx.ownerGapReader?.(req)) as unknown as RefConnectorsListPage,
        });
        res.json(envelope);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectorManifests(
  app: AppLike,
  ctx: Pick<MountRefConnectorsContext, "handleError" | "requireOwnerSession"> & {
    listRegisteredConnectorManifests: () => Promise<{
      data: readonly Record<string, unknown>[];
      unreadable_connector_ids: readonly string[];
    }>;
  }
): void {
  app.get("/_ref/connector-manifests", ctx.requireOwnerSession, async (_req: RouteRequest, res: RouteResponse) => {
    try {
      res.json({ object: "list", ...(await ctx.listRegisteredConnectorManifests()) });
    } catch (err) {
      ctx.handleError(res, err);
    }
  });
}

/**
 * Fleet verdict for the caller's own data sources; the console consumes this
 * server composition. Every source name and count in it comes from the caller's
 * own inventory and summaries; the only server-wide input is the runtime state.
 */
export function mountRefFleetHealth(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/fleet-health",
    { contract: "refGetFleetHealth" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        res.json(await ctx.getFleetHealthVerdict(ownPersonScope(req)));
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// Reference-only connector detail. The canonical `ref.connectors.detail`
// operation owns the `ref_connector_detail` envelope discriminator and
// the not-found mapping; the host adapter translates host-internal
// `RefControlError`s into the same `not_found` / `connector_invalid`
// shape the route exposed before mount.
export function mountRefConnectorDetail(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connectors/:connectorId",
    { contract: "refGetConnector" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        // No route-owned barrier call here (Sol P1.2) — `getConnectorDetail`
        // below always runs its own barrier internally, scoped to the
        // resolved connection once it resolves one.
        const connectorId = decodeURIComponent(req.params.connectorId as string);
        const envelope = await executeRefConnectorDetail(
          { connectorId },
          {
            getConnectorDetail: async (id) => {
              try {
                const detail = await ctx.getConnectorDetail(id, { scope: ownPersonScope(req), ...(ctx.ownerGapReader ? { ownerGaps: ctx.ownerGapReader(req) } : {}) });
                if (!detail) {
                  return null;
                }
                const { object: _ignored, ...rest } = detail as Record<string, unknown>;
                return rest as unknown as Awaited<
                  ReturnType<Parameters<typeof executeRefConnectorDetail>[1]["getConnectorDetail"]>
                >;
              } catch (err) {
                if (err && (err as { code?: string }).code === "not_found") {
                  return null;
                }
                throw err;
              }
            },
          }
        );
        res.json(envelope);
      } catch (err) {
        if (err instanceof RefConnectorDetailNotFoundError) {
          const wrapped = new Error(err.message) as Error & { code?: string };
          wrapped.code = "not_found";
          ctx.handleError(res, wrapped);
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}

// Reference-only per-connector schedule view. The canonical
// `ref.connector-schedule.get` operation owns the success projection and
// the typed not-found failure shape; the host adapter translates the
// typed error into the existing PDPP 404 `not_found` envelope.
export function mountRefConnectorScheduleGet(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connectors/:connectorId/schedule",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const connectorId = decodeURIComponent(req.params.connectorId as string);
      try {
        const namespace = await resolveRefConnectorNamespace(ctx, req, connectorId);
        const schedule = await executeRefConnectorScheduleGet(
          { connectorId: namespace.connectorInstanceId },
          {
            getConnectorSchedule: async () =>
              ctx.getSchedule(namespace.connectorId, {
                connectorInstanceId: namespace.connectorInstanceId,
              }),
          }
        );
        res.json(schedule);
      } catch (err) {
        if (err instanceof RefConnectorScheduleGetNotFoundError) {
          ctx.pdppError(res, 404, "not_found", err.message);
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}

// ─── Connection list / detail / display-name PATCH ──────────────────────

export function mountRefConnectionsList(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connections",
    { contract: "refListConnections" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const ownerSubjectId = ownDataOwner(req);
        const rawConnectorId = ctx.resolveSingleConnectorIdQueryValue(req.query.connector_id);
        // Canonicalize the owner-supplied connector_id filter so a URL-shaped
        // value (e.g. https://registry.pdpp.dev/connectors/spotify) matches the
        // canonical key the instances are stored under. Accept the legacy alias
        // at the boundary, then compare canonically. See canonicalize-connector-keys
        // Decision 1: connector instances bind to canonical keys only.
        const connectorId = rawConnectorId
          ? (ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId)
          : rawConnectorId;
        const status = ctx.resolveSingleConnectorIdQueryValue(req.query.status);
        const store = ctx.createRequestConnectorInstanceStore();
        const instances = await store.listByOwner(ownerSubjectId);
        const schedules = await ctx.listSchedules();
        const schedulesByInstanceId = new Map<string, unknown>(
          schedules
            .filter((schedule) => schedule?.connector_instance_id)
            .map((schedule) => [schedule.connector_instance_id as string, schedule])
        );
        const data = instances
          .filter((instance) => connectorIdMatchesFilter(ctx, instance, connectorId))
          .filter((instance) => !status || instance.status === status)
          .map((instance) =>
            projectRefConnection(instance, schedulesByInstanceId, (id) => ctx.canonicalConnectorKey(id))
          );
        res.json({ data, object: "list" });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectorInstancesList(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connector-instances",
    { contract: "refListConnectorInstances" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const ownerSubjectId = ownDataOwner(req);
        const rawConnectorId = ctx.resolveSingleConnectorIdQueryValue(req.query.connector_id);
        // Canonicalize the connector_id filter so URL-shaped or legacy-alias
        // values match the canonical key instances are stored under. See
        // canonicalize-connector-keys Decision 1.
        const connectorId = rawConnectorId
          ? (ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId)
          : rawConnectorId;
        const status = ctx.resolveSingleConnectorIdQueryValue(req.query.status);
        const store = ctx.createRequestConnectorInstanceStore();
        const instances = await store.listByOwner(ownerSubjectId);
        const data = instances
          .filter((instance) => connectorIdMatchesFilter(ctx, instance, connectorId))
          .filter((instance) => !status || instance.status === status)
          .map((instance) => projectRefConnection(instance, new Map(), (id) => ctx.canonicalConnectorKey(id)));
        res.json({ data, object: "list" });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionDetail(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connections/:connectorInstanceId",
    { contract: "refGetConnection" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        await sendRefConnectionDetail(ctx, req, res, connectorInstanceId);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectorInstanceDetail(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.get(
    "/_ref/connector-instances/:connectorInstanceId",
    { contract: "refGetConnectorInstance" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        await sendRefConnectionDetail(ctx, req, res, connectorInstanceId);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// PATCH /_ref/connections/:connectorInstanceId — owner-authenticated
// mutation of the owner-meaningful `display_name` carried on the
// public read contract. Operator-only surface; grant-authorized tokens
// SHALL NOT reach this route (gated by `ctx.requireOwnerSession`).
//
// Spec: openspec/changes/expose-connection-identity-on-public-read/
//       specs/reference-implementation-architecture/spec.md
//       (#"Owner-meaningful display name SHALL be owner-editable")
export function mountRefConnectionSetDisplayName(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.patch(
    "/_ref/connections/:connectorInstanceId",
    { contract: "refSetConnectionDisplayName" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        const body = (req.body as Record<string, unknown> | null) || {};
        const displayName = body.display_name;
        if (typeof displayName !== "string" || !displayName.trim()) {
          ctx.pdppError(res, 400, "invalid_request", "display_name must be a non-empty string", "display_name");
          return;
        }
        const ownerSubjectId = ownDataOwner(req);
        // Confirm the instance belongs to this owner before mutating; the
        // store also enforces this in its WHERE clause so a stolen id
        // cannot cross owners even if this preflight is skipped.
        // A paused or disconnected source still shows its records, so its name
        // can still be changed.
        await resolveRefConnectionNamespace(ctx, req, connectorInstanceId, { allowStatuses: READABLE_CONNECTION_STATUSES });
        const store = ctx.createRequestConnectorInstanceStore();
        const updated = await store.setDisplayName(connectorInstanceId, {
          displayName: displayName.trim(),
          ownerSubjectId,
          updatedAt: new Date().toISOString(),
        });
        ctx.invalidateConnectorSummariesCache?.();
        // Terminal-gate revision (2026-07-29): `store.setDisplayName` now
        // marks summary evidence dirty in the SAME transaction as the
        // display_name write (server/stores/connector-instance-store.ts) —
        // a separate post-hoc call here would be redundant, not additive.
        const schedule = await ctx.getSchedule(updated.connectorId, {
          connectorInstanceId: updated.connectorInstanceId,
        });
        res.json(
          projectRefConnection(
            updated,
            new Map<string, unknown>(schedule ? [[updated.connectorInstanceId, schedule]] : []),
            (id) => ctx.canonicalConnectorKey(id)
          )
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// ─── Action routes (run / schedule put / pause / resume / delete) ───────

function readExplicitRunForce(req: RouteRequest): boolean {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const body = req.body;
  return Boolean(
    body && typeof body === "object" && !Array.isArray(body) && (body as { force?: unknown }).force === true
  );
}

function readRunAdmission(req: RouteRequest): RunAdmission {
  const { body } = req;
  if (!(body && typeof body === "object" && !Array.isArray(body))) {
    return "collection";
  }
  const raw = (body as { run_admission?: unknown }).run_admission;
  if (raw === undefined) {
    return "collection";
  }
  if (raw === "setup" || raw === "browser_enrollment") {
    return raw;
  }
  const err = new Error("run_admission must be setup or browser_enrollment when provided") as Error & { code: string };
  err.code = "invalid_request";
  throw err;
}

function runAdmissionStatuses(runAdmission: RunAdmission): readonly string[] {
  if (runAdmission === "browser_enrollment") {
    return ["draft"];
  }
  if (runAdmission === "setup") {
    return ["active", "draft"];
  }
  return ["active"];
}

function readRunId(started: unknown): string | null {
  if (!started || typeof started !== "object") {
    return null;
  }
  const runId = (started as { run_id?: unknown }).run_id;
  return typeof runId === "string" ? runId : null;
}

function isSafeResourceStreamName(stream: string): boolean {
  return stream.length > 0 && stream !== "__proto__" && stream !== "constructor" && stream !== "prototype";
}

function invalidRunResources(message: string): never {
  const err = new Error(message) as Error & { code: string };
  err.code = "invalid_request";
  throw err;
}

function isStringArray(values: unknown): values is string[] {
  return Array.isArray(values) && values.every((value) => typeof value === "string");
}

function readRunResourcesObject(req: RouteRequest): Record<string, unknown> | undefined {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const body = req.body;
  if (!(body && typeof body === "object" && !Array.isArray(body))) {
    return;
  }
  const { resources: raw = null } = body as { resources?: unknown };
  if (raw === null) {
    return;
  }
  if (!(typeof raw === "object" && !Array.isArray(raw))) {
    invalidRunResources("run resources must be an object keyed by stream");
  }
  return raw as Record<string, unknown>;
}

function assertRunResourceEntry(stream: string, values: unknown): asserts values is string[] {
  if (!(isSafeResourceStreamName(stream) && isStringArray(values))) {
    invalidRunResources("run resources must map stream names to string arrays");
  }
}

function normalizeRunResourceEntry(stream: string, values: unknown): readonly [string, string[]] {
  assertRunResourceEntry(stream, values);
  const cleaned = [...new Set(values.filter((value) => value.length > 0))];
  if (cleaned.length === 0) {
    invalidRunResources("run resources must include at least one resource id per stream");
  }
  return [stream, cleaned];
}

function readRunResources(req: RouteRequest): Readonly<Record<string, readonly string[]>> | undefined {
  const raw = readRunResourcesObject(req);
  if (raw === undefined) {
    return;
  }
  const resources: Record<string, string[]> = {};
  for (const [stream, values] of Object.entries(raw)) {
    const [, cleaned] = normalizeRunResourceEntry(stream, values);
    resources[stream] = cleaned;
  }
  if (Object.keys(resources).length === 0) {
    invalidRunResources("run resources must include at least one stream");
  }
  return resources;
}

async function executeRunNow(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  res: RouteResponse,
  namespace: ConnectorNamespace,
  audit: {
    connectorKey: string | null;
    connectionId: string | null;
    force: boolean;
    ownerSubjectId: string | null;
    runAdmission: RunAdmission;
    tombstoneCleared?: boolean;
    retryOlderItems?: boolean;
    importSetId?: string | undefined;
    sourceFileUploadId?: string | undefined;
    usePendingImportSet?: boolean;
  }
): Promise<void> {
  assertRemoteControlSupported(namespace);
  const resources = readRunResources(req);
  // See `owner-connection-run.ts` for the semantics; parsed identically here so
  // the console surface and the owner-bearer surface agree on what the flag
  // means. Strict `=== true`, so an ordinary run is unaffected.
  const fullRefresh = (req.body as Record<string, unknown> | null | undefined)?.full_refresh === true;
  if (audit.retryOlderItems) {
    const store = getDefaultConnectorDetailGapStore() as ReturnType<typeof createPostgresConnectorDetailGapStore>;
    try {
      for (const reason of OWNER_RETRY_REQUEUE_REASONS) {
        // biome-ignore lint/performance/noAwaitInLoops: complete each scoped write before starting the next, including on partial failure.
        await store.requeueQuarantinedTerminalGapsForConnectorInstance(
          namespace.connectorId,
          namespace.connectorInstanceId,
          { reason }
        );
      }
    } finally {
      // The requeue is durable even if a concurrent run wins run admission.
      ctx.invalidateConnectorSummariesCache?.();
    }
  }
  const importRun =
    !audit.sourceFileUploadId && audit.usePendingImportSet && audit.ownerSubjectId && ctx.prepareManualImportRun
      ? await ctx.prepareManualImportRun(ownPersonScope(req), {
          connectionId: namespace.connectorInstanceId,
          setId: audit.importSetId,
        })
      : null;
  if (audit.importSetId && !importRun) {
    ctx.pdppError(res, 404, "manual_upload_artifact_not_found", "This import is unavailable for this source.");
    return;
  }
  if (importRun && !importRun.start) {
    res.status(202).json({ run_id: importRun.runId });
    return;
  }
  let started: unknown;
  try {
    started = await ctx.runNow(namespace.connectorId, {
      connectorInstanceId: namespace.connectorInstanceId,
      continueHistory: true,
      force: audit.force,
      fullRefresh,
      ...(audit.ownerSubjectId ? { ownerSubjectId: audit.ownerSubjectId } : {}),
      ...(audit.runAdmission === "collection" ? {} : { runAdmission: audit.runAdmission }),
      ...(resources ? { resources } : {}),
      ...(importRun ? { runId: importRun.runId, standaloneImport: true } : {}),
      ...(audit.sourceFileUploadId ? { sourceFileUploadId: audit.sourceFileUploadId } : {}),
    });
  } catch (err) {
    if (importRun) await ctx.undoManualImportRun?.(ownPersonScope(req), namespace.connectorInstanceId, importRun.runId);
    throw err;
  }
  ctx.invalidateConnectorSummariesCache?.();
  // Scoped, awaited dirty marking: starting a run is a run-lifecycle event
  // that changes this connection's last-run evidence. Instance id known.
  await ctx.markConnectorSummaryEvidenceDirty?.({
    connectorInstanceId: namespace.connectorInstanceId,
    reason: "ref run-now started a run for this connection",
  });
  await emitConnectionControlAudit(ctx, res, {
    connectionId: audit.connectionId,
    connectorKey: audit.connectorKey,
    eventType: "owner_agent.connection.run",
    force: audit.force,
    operation: "run_now",
    outcome: "succeeded",
    ownerSubjectId: audit.ownerSubjectId,
    runId: readRunId(started),
    ...(audit.tombstoneCleared ? { tombstoneCleared: true } : {}),
  });
  res.status(202).json(started);
}

export function mountRefConnectorRun(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connectors/:connectorId/run",
    { contract: "refRunConnector" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const ownerSubjectId = ownDataOwner(req);
      const force = readExplicitRunForce(req);
      let connectionId: string | null = null;
      let connectorKey: string | null = null;
      try {
        const connectorId = decodeURIComponent(req.params.connectorId as string);
        // An owner-session run addressed by connector id is the explicit
        // "connect this source" action. If the owner deleted the default-account
        // connection earlier, its tombstone would refuse the re-materialization
        // below; the owner asking again is the one intent that lets the source
        // come back. It starts as a new connection; apps need a new approval.
        // Implicit paths (scheduler, ingest) never reach this and keep the guard.
        const tombstoneCleared =
          (await ctx.clearDefaultAccountTombstone?.({
            connectorId: ctx.canonicalConnectorKey(connectorId) ?? connectorId,
            ownerSubjectId,
          })) === true;
        const namespace = await resolveRefConnectorNamespace(ctx, req, connectorId);
        connectionId = namespace.connectorInstanceId;
        connectorKey = ctx.canonicalConnectorKey(namespace.connectorId) ?? namespace.connectorId;
        await executeRunNow(ctx, req, res, namespace, {
          connectionId,
          connectorKey,
          force,
          ownerSubjectId,
          runAdmission: "collection",
          tombstoneCleared,
        });
      } catch (err) {
        await emitConnectionControlAudit(ctx, res, {
          connectionId,
          connectorKey,
          error: err,
          eventType: "owner_agent.connection.run",
          force,
          operation: "run_now",
          outcome: "failed",
          ownerSubjectId,
        });
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionRun(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/run",
    { contract: "refRunConnection" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const ownerSubjectId = ownDataOwner(req);
      const force = readExplicitRunForce(req);
      let askedConnectionId: string | null = null;
      let connectionId: string | null = null;
      let connectorKey: string | null = null;
      let runAdmission: RunAdmission = "collection";
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        askedConnectionId = connectorInstanceId;
        runAdmission = readRunAdmission(req);
        // Additive branch: a recovered historical-archive row lands `paused`
        // and would otherwise 400 here (`runAdmissionStatuses` allows
        // `active` for "collection" and `active`/`draft` for "setup", never
        // `paused`). Resume it first — same guard as the dedicated resume
        // routes (owner + historical_archive required) — so the console's
        // normal "Sync now" click (`runAdmission: "setup"`, per
        // `sources/actions.ts`) and an owner-launched browser session
        // (`runAdmission: "collection"`, the default) against a recovered
        // row both proceed normally instead of failing. Deliberately
        // EXCLUDES "browser_enrollment": that admission is the pre-credential
        // draft-shell enrollment path and never legitimately targets an
        // already-paused row. Every other target (already active, draft,
        // revoked, or a paused row of a different binding kind) is
        // untouched: the hook itself no-ops for those, so this call changes
        // nothing about the existing draft-row browser-enrollment path or
        // any other run-now caller.
        if (
          (runAdmission === "collection" || runAdmission === "setup") &&
          ctx.resumeHistoricalArchiveConnectionIfPaused
        ) {
          await ctx.resumeHistoricalArchiveConnectionIfPaused({
            connectorInstanceId,
            ownerSubjectId,
          });
        }
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId, {
          allowStatuses: runAdmissionStatuses(runAdmission),
        });
        connectionId = namespace.connectorInstanceId;
        connectorKey = ctx.canonicalConnectorKey(namespace.connectorId) ?? namespace.connectorId;
        const body = req.body as Record<string, unknown> | null | undefined;
        const importSetId = body?.import_set_id;
        const sourceFileUploadId = body?.source_file_upload_id;
        if (sourceFileUploadId !== undefined && (typeof sourceFileUploadId !== "string" || !sourceFileUploadId || importSetId || runAdmission !== "setup")) {
          ctx.pdppError(res, 400, "invalid_request", "Choose one saved file set for this sync.");
          return;
        }
        await executeRunNow(ctx, req, res, namespace, {
          connectionId,
          connectorKey,
          force,
          ownerSubjectId,
          runAdmission,
          importSetId: typeof importSetId === "string" ? importSetId : undefined,
          sourceFileUploadId: typeof sourceFileUploadId === "string" ? sourceFileUploadId : undefined,
          usePendingImportSet: runAdmission === "setup",
          retryOlderItems: (req.body as Record<string, unknown> | null | undefined)?.retry_older_items === true,
        });
      } catch (err) {
        await emitConnectionControlAudit(ctx, res, {
          askedConnectionId,
          connectionId,
          connectorKey,
          error: err,
          eventType: "owner_agent.connection.run",
          force,
          operation: "run_now",
          outcome: "failed",
          ownerSubjectId,
        });
        if (err instanceof ConnectionFileUploadError) ctx.pdppError(res, err.status, err.code, err.message);
        else ctx.handleError(res, err);
      }
    }
  );
}

type ScheduleChange = "set_schedule" | "pause_schedule" | "resume_schedule" | "delete_schedule";

/** One Activity entry for a schedule the owner changed, of the same kind as an agent's change. */
async function emitScheduleChange(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  res: RouteResponse,
  namespace: ConnectorNamespace,
  operation: ScheduleChange
): Promise<void> {
  await emitConnectionControlAudit(ctx, res, {
    connectionId: namespace.connectorInstanceId,
    connectorKey: ctx.canonicalConnectorKey(namespace.connectorId) ?? namespace.connectorId,
    eventType: "owner_agent.connection.schedule",
    operation,
    outcome: "succeeded",
    ownerSubjectId: ownDataOwner(req),
  });
}

export function mountRefConnectorScheduleUpsert(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.put(
    "/_ref/connectors/:connectorId/schedule",
    { contract: "refPutConnectorSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorId = decodeURIComponent(req.params.connectorId as string);
        await ctx.resolveRegisteredConnectorManifest(connectorId);
        const namespace = await resolveRefConnectorNamespace(ctx, req, connectorId);
        assertRemoteControlSupported(namespace);
        const result = await ctx.upsertSchedule(namespace.connectorId, req.body || {}, {
          connectorInstanceId: namespace.connectorInstanceId,
        });
        await ctx.onScheduleMutation?.();
        ctx.invalidateConnectorSummariesCache?.();
        // Scoped, awaited dirty marking: a schedule upsert changes this
        // connection's schedule/refresh-policy evidence. Instance id known.
        await ctx.markConnectorSummaryEvidenceDirty?.({
          connectorInstanceId: namespace.connectorInstanceId,
          reason: "ref schedule upsert changed connection schedule evidence",
        });
        await emitScheduleChange(ctx, req, res, namespace, "set_schedule");
        // Include policy_warning in the response so dashboard can surface
        // it without a second round-trip.
        const responseBody = result.policy_warning
          ? { ...(result.schedule as Record<string, unknown>), policy_warning: result.policy_warning }
          : result.schedule;
        res.json(responseBody);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionScheduleUpsert(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.put(
    "/_ref/connections/:connectorInstanceId/schedule",
    { contract: "refPutConnectionSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
        assertRemoteControlSupported(namespace);
        await ctx.resolveRegisteredConnectorManifest(namespace.connectorId);
        const result = await ctx.upsertSchedule(namespace.connectorId, req.body || {}, {
          connectorInstanceId: namespace.connectorInstanceId,
        });
        await ctx.onScheduleMutation?.();
        ctx.invalidateConnectorSummariesCache?.();
        // Scoped, awaited dirty marking: a schedule upsert changes this
        // connection's schedule/refresh-policy evidence. Instance id known.
        await ctx.markConnectorSummaryEvidenceDirty?.({
          connectorInstanceId: namespace.connectorInstanceId,
          reason: "ref schedule upsert changed connection schedule evidence",
        });
        await emitScheduleChange(ctx, req, res, namespace, "set_schedule");
        const responseBody = result.policy_warning
          ? { ...(result.schedule as Record<string, unknown>), policy_warning: result.policy_warning }
          : result.schedule;
        res.json(responseBody);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

async function executeScheduleToggle(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  res: RouteResponse,
  namespace: ConnectorNamespace,
  enabled: boolean,
  reason: string
): Promise<void> {
  assertRemoteControlSupported(namespace);
  const schedule = await ctx.setScheduleEnabled(namespace.connectorId, enabled, {
    connectorInstanceId: namespace.connectorInstanceId,
  });
  await ctx.onScheduleMutation?.();
  ctx.invalidateConnectorSummariesCache?.();
  await ctx.markConnectorSummaryEvidenceDirty?.({
    connectorInstanceId: namespace.connectorInstanceId,
    reason,
  });
  await emitScheduleChange(ctx, req, res, namespace, enabled ? "resume_schedule" : "pause_schedule");
  res.json(schedule);
}

export function mountRefConnectorSchedulePause(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connectors/:connectorId/schedule/pause",
    { contract: "refPauseConnectorSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorId = decodeURIComponent(req.params.connectorId as string);
        const namespace = await resolveRefConnectorNamespace(ctx, req, connectorId);
        await executeScheduleToggle(
          ctx,
          req,
          res,
          namespace,
          false,
          "ref schedule pause changed connection schedule evidence"
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionSchedulePause(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/schedule/pause",
    { contract: "refPauseConnectionSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
        await executeScheduleToggle(
          ctx,
          req,
          res,
          namespace,
          false,
          "ref schedule pause changed connection schedule evidence"
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectorScheduleResume(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connectors/:connectorId/schedule/resume",
    { contract: "refResumeConnectorSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorId = decodeURIComponent(req.params.connectorId as string);
        const namespace = await resolveRefConnectorNamespace(ctx, req, connectorId);
        await executeScheduleToggle(
          ctx,
          req,
          res,
          namespace,
          true,
          "ref schedule resume changed connection schedule evidence"
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionScheduleResume(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/schedule/resume",
    { contract: "refResumeConnectionSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
        await executeScheduleToggle(
          ctx,
          req,
          res,
          namespace,
          true,
          "ref schedule resume changed connection schedule evidence"
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

async function executeScheduleDelete(
  ctx: MountRefConnectorsContext,
  req: RouteRequest,
  res: RouteResponse,
  namespace: ConnectorNamespace,
  notFoundMessage: string
): Promise<void> {
  assertRemoteControlSupported(namespace);
  const deleted = await ctx.deleteSchedule(namespace.connectorId, {
    connectorInstanceId: namespace.connectorInstanceId,
  });
  if (!deleted) {
    ctx.pdppError(res, 404, "not_found", notFoundMessage);
    return;
  }
  await ctx.onScheduleMutation?.();
  ctx.invalidateConnectorSummariesCache?.();
  // Scoped, awaited dirty marking: deleting a schedule changes this
  // connection's schedule/refresh-policy evidence. Instance id known.
  await ctx.markConnectorSummaryEvidenceDirty?.({
    connectorInstanceId: namespace.connectorInstanceId,
    reason: "ref schedule delete changed connection schedule evidence",
  });
  await emitScheduleChange(ctx, req, res, namespace, "delete_schedule");
  res.status(204).end();
}

export function mountRefConnectorScheduleDelete(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.delete(
    "/_ref/connectors/:connectorId/schedule",
    { contract: "refDeleteConnectorSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorId = decodeURIComponent(req.params.connectorId as string);
        const namespace = await resolveRefConnectorNamespace(ctx, req, connectorId);
        await executeScheduleDelete(ctx, req, res, namespace, `Schedule not found for connector: ${connectorId}`);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionScheduleDelete(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.delete(
    "/_ref/connections/:connectorInstanceId/schedule",
    { contract: "refDeleteConnectionSchedule" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
        await executeScheduleDelete(ctx, req, res, namespace, `Schedule not found for connection: ${connectorInstanceId}`);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// ─── Connection revoke / delete (owner-session siblings of the bearer routes) ──
//
// These two routes give the operator console a way to revoke and delete one
// configured connection over its existing owner-session auth, without an
// owner-agent bearer. They are deliberately thin: each delegates to the SAME
// connector-instance store primitive the owner-agent bearer route uses
// (`updateStatus` for revoke, `deleteConnection` for delete, wired with the same
// injected `purge` phases in `server/index.js`) and emits the SAME non-secret
// audit event type, differing only in the auth adapter (`requireOwnerSession`
// cookie vs `requireToken` + `requireOwner` bearer) and the owner-subject source
// (`getOwnerSubjectId` session vs token). No deletion/revoke cascade is
// re-implemented here; the console path cannot diverge from the agent path
// because both bottom out in one store method per action.
//
// Spec: openspec/changes/add-console-connection-revoke-delete-controls/specs/
//       reference-implementation-architecture/spec.md
//       (#"Owner-session connection revoke and delete SHALL reuse the
//         owner-agent cascade implementation")

function buildConnectionControlAuditTrace(ctx: MountRefConnectorsContext, res: RouteResponse): TraceContext {
  const trace = ctx.createTraceContext();
  const requestId = ctx.ensureRequestId(res);
  ctx.setReferenceTraceId(res, trace.trace_id);
  return {
    request_id: requestId,
    scenario_id: trace.scenario_id,
    trace_id: trace.trace_id,
  };
}

// Emits one non-secret audit event for an owner-session connection control
// action. The `event_type` matches the owner-agent bearer route's so the
// console path and the agent path appear under one audit stream per action;
// `actor_type` is `owner_session` to distinguish the surface. Never logs
// session credentials, provider secrets, or record contents.
async function emitConnectionControlAudit(
  ctx: MountRefConnectorsContext,
  res: RouteResponse,
  args: {
    // The id in the request. It can name nobody's connection or another owner's.
    askedConnectionId?: string | null;
    // Set only after the connection was resolved as this owner's: it files the event.
    connectionId?: string | null;
    connectorKey?: string | null;
    deletionSummary?: ConnectionDeleteSummary | null;
    error?: unknown;
    eventType:
      | "owner_agent.connection.run"
      | "owner_agent.connection.revoke"
      | "owner_agent.connection.delete"
      | "owner_agent.connection.reactivate"
      | "owner_agent.connection.browser_profile_purge"
      | "owner_agent.connection.schedule";
    force?: boolean;
    operation: "run_now" | "revoke" | "delete" | "reactivate" | "purge_browser_profile" | ScheduleChange;
    outcome: "succeeded" | "failed";
    ownerSubjectId?: string | null;
    profilePurge?: BrowserProfilePurgeResult | null;
    runId?: string | null;
    tombstoneCleared?: boolean;
    trace?: TraceContext;
  }
): Promise<void> {
  const trace = args.trace ?? buildConnectionControlAuditTrace(ctx, res);
  const code = (args.error as { code?: unknown } | null)?.code;
  await ctx.emitSpineEvent({
    actor_id: args.ownerSubjectId ?? "owner_session",
    actor_type: "owner_session",
    data: {
      actor_kind: "owner_session",
      connection_id: args.connectionId ?? null,
      connector_key: args.connectorKey ?? null,
      operation: args.operation,
      outcome: args.outcome,
      selector: "connection_id",
      ...(args.operation === "run_now"
        ? {
            forced: args.force === true,
            run_id: args.runId ?? null,
          }
        : {}),
      ...(args.tombstoneCleared ? { tombstone_cleared: true } : {}),
      ...(args.profilePurge ? { profile_purge: args.profilePurge } : {}),
      target_resource:
        args.operation === "run_now"
          ? "connection_run"
          : args.eventType === "owner_agent.connection.schedule"
            ? "connection_schedule"
            : "connection",
      ...(args.deletionSummary
        ? {
            deletion_summary: {
              deleted_record_count: args.deletionSummary.deleted_record_count,
              deleted_stream_count: args.deletionSummary.deleted_stream_count,
              device_refs_cleared: args.deletionSummary.device_refs_cleared,
              schedule_deleted: args.deletionSummary.schedule_deleted,
            },
          }
        : {}),
      ...(args.error ? { error: { code: typeof code === "string" ? code : "api_error" } } : {}),
    },
    event_type: args.eventType,
    object_id: args.connectionId || args.askedConnectionId || args.connectorKey || "unknown_connection",
    object_type: "connection",
    request_id: trace.request_id,
    scenario_id: trace.scenario_id,
    status: args.outcome,
    subject_id: args.ownerSubjectId ?? null,
    subject_type: "subject",
    trace_id: trace.trace_id,
  });
}

// POST /_ref/connections/:connectorInstanceId/revoke — owner-session revoke of
// one configured connection. Resolves + owner-verifies the connection through
// the shared namespace resolver, flips exactly that instance to `revoked` via
// the shared store primitive, and emits a non-secret revoke audit. Zero cascade:
// already-collected records, grants, and audit are preserved; a repeat revoke
// surfaces the store's typed `connector_instance_inactive` through `handleError`.
export function mountRefConnectionRevoke(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/revoke",
    { contract: "refRevokeConnection" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const ownerSubjectId = ownDataOwner(req);
      let askedConnectionId: string | null = null;
      let connectionId: string | null = null;
      let connectorKey: string | null = null;
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        askedConnectionId = connectorInstanceId;
        // A source that holds records but is still marked as in set-up gets its real state first. Disconnected as it
        // is, it would be read as an attempt that never connected, and its records would be out of reach.
        const target = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId, {
          allowStatuses: ["active", "paused", "draft"],
        });
        await ctx.restoreDraftWithHistory?.(target.connectorInstanceId);
        // A paused source can be disconnected too: pausing is not a reason to keep a sign-in the owner wants gone.
        // The state a half set-up source gets back can itself be "disconnected": then this request has nothing left to do.
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId, {
          allowStatuses: target.status === "draft" ? ["active", "paused", "revoked"] : ["active", "paused"],
        });
        connectionId = namespace.connectorInstanceId;
        connectorKey = ctx.canonicalConnectorKey(namespace.connectorId) ?? namespace.connectorId;
        const stamp = ctx.now ? ctx.now() : new Date().toISOString();
        const trace = buildConnectionControlAuditTrace(ctx, res);
        const revoked = namespace.status === "revoked" ? { revokedAt: stamp, status: "revoked" } : await Promise.resolve(
          ctx.updateConnectorInstanceStatus(namespace.connectorInstanceId, {
            credentialStateChange: {
              actorId: ownerSubjectId,
              actorType: "owner_session",
              cause: "owner_revoked",
              requestId: trace.request_id,
              traceId: trace.trace_id,
            },
            revokedAt: stamp,
            sourceBindingPatch: { revocation_reason: "owner_revoked" },
            status: "revoked",
            updatedAt: stamp,
          })
        );
        ctx.invalidateConnectorSummariesCache?.();
        // Terminal-gate revision (2026-07-29): `updateConnectorInstanceStatus`
        // (-> `store.updateStatus`) now marks summary evidence dirty in the
        // SAME transaction as the status write — a separate post-hoc call
        // here would be redundant, not additive.
        // Revoke stops future collection, so the logged-in browser session goes
        // too. A failure is reported, never a failed revoke.
        const profilePurge = ctx.purgeBrowserProfile
          ? await ctx.purgeBrowserProfile({ connectorInstanceId: connectionId, connectorKey })
          : null;
        await emitConnectionControlAudit(ctx, res, {
          connectionId,
          connectorKey,
          eventType: "owner_agent.connection.revoke",
          operation: "revoke",
          outcome: "succeeded",
          ownerSubjectId,
          profilePurge,
          trace,
        });
        res.status(200).json({
          connection_id: connectionId,
          connector_id: connectorKey,
          connector_key: connectorKey,
          object: "ref_connection_revoke",
          ...(profilePurge ? { profile_purge: profilePurge } : {}),
          revoked_at: revoked.revokedAt ?? stamp,
          status: revoked.status ?? "revoked",
        });
      } catch (err) {
        await emitConnectionControlAudit(ctx, res, {
          askedConnectionId,
          connectionId,
          connectorKey,
          error: err,
          eventType: "owner_agent.connection.revoke",
          operation: "revoke",
          outcome: "failed",
          ownerSubjectId,
        });
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/connections/:connectorInstanceId/browser-profile/purge — owner-
// session retry of the post-commit browser-profile purge. A delete or revoke
// reports `profile_purge.status: "failed"` when the purge could not run (for
// example a browser still held the profile); a second delete or revoke cannot
// reach the purge again, so this route runs the same purger for a connection
// that is already removed: revoked (the row still exists) or deleted (its
// tombstone records the owner and connector). An active connection is refused,
// because its session is still in use.
export function mountRefConnectionBrowserProfilePurge(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/browser-profile/purge",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const ownerSubjectId = ownDataOwner(req);
      const askedConnectionId = decodeURIComponent(req.params.connectorInstanceId as string);
      let connectionId: string | null = null;
      let connectorKey: string | null = null;
      try {
        const store = ctx.createRequestConnectorInstanceStore();
        const instance = await store.get(askedConnectionId);
        let connectorId: string | null = null;
        if (instance) {
          if (instance.ownerSubjectId === ownerSubjectId && instance.status !== "revoked") {
            ctx.pdppError(
              res,
              409,
              "connection_not_removed",
              "This connection is not revoked or deleted, so its browser session is still in use."
            );
            return;
          }
          connectorId = instance.ownerSubjectId === ownerSubjectId ? instance.connectorId : null;
        } else {
          const tombstone = (await store.getTombstoneByConnectionId?.(askedConnectionId)) ?? null;
          connectorId = tombstone?.ownerSubjectId === ownerSubjectId ? tombstone.connectorId : null;
        }
        if (!(connectorId && ctx.purgeBrowserProfile)) {
          ctx.pdppError(res, 404, "connector_instance_not_found", "No removed connection with this id was found.");
          return;
        }
        connectionId = askedConnectionId;
        connectorKey = ctx.canonicalConnectorKey(connectorId) ?? connectorId;
        const profilePurge = await ctx.purgeBrowserProfile({
          connectorInstanceId: connectionId,
          connectorKey,
        });
        await emitConnectionControlAudit(ctx, res, {
          connectionId,
          connectorKey,
          eventType: "owner_agent.connection.browser_profile_purge",
          operation: "purge_browser_profile",
          outcome: "succeeded",
          ownerSubjectId,
          profilePurge,
        });
        res.status(200).json({
          connection_id: connectionId,
          connector_key: connectorKey,
          object: "ref_connection_browser_profile_purge",
          profile_purge: profilePurge,
        });
      } catch (err) {
        await emitConnectionControlAudit(ctx, res, {
          askedConnectionId,
          connectionId,
          connectorKey,
          error: err,
          eventType: "owner_agent.connection.browser_profile_purge",
          operation: "purge_browser_profile",
          outcome: "failed",
          ownerSubjectId,
        });
        ctx.handleError(res, err);
      }
    }
  );
}

export function mountRefConnectionResetState(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/reset-state",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (!ctx.resetConnectionState) throw new Error("Connection state reset is unavailable.");
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        const ownerSubjectId = ownDataOwner(req);
        const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
        const started = (await ctx.resetConnectionState({
          connectorInstanceId: namespace.connectorInstanceId,
          ownerSubjectId,
        })) as { run_id?: unknown };
        if (typeof started?.run_id !== "string") throw new Error("Reset did not admit a full sync run.");
        res.status(202).json({
          connection_id: namespace.connectorInstanceId,
          connector_id: namespace.connectorId,
          object: "ref_connection_state_reset",
          reset: true,
          run_id: started.run_id,
        });
      } catch (error) {
        ctx.handleError(res, error);
      }
    }
  );
}

/** Owner-session control of one existing dirty search-index scope. */
export function mountRefConnectionSearchIndexControl(app: AppLike, ctx: MountRefConnectorsContext): void {
  const register = (
    action: "park" | "rearm",
    mutate:
      | MountRefConnectorsContext["parkSearchIndexDirtyScope"]
      | MountRefConnectorsContext["rearmSearchIndexDirtyScope"]
  ) => {
    app.post(
      `/_ref/connections/:connectorInstanceId/search-index/:stream/${action}`,
      ctx.requireOwnerSession,
      ctx.requireReadAuthority,
      async (req: RouteRequest, res: RouteResponse) => {
        try {
          const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
          const stream = decodeURIComponent(req.params.stream as string);
          const namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId);
          const changed = mutate
            ? await mutate({
                connectorInstanceId: namespace.connectorInstanceId,
                stream,
              })
            : false;
          if (!changed) {
            ctx.pdppError(
              res,
              404,
              "search_index_scope_not_found",
              "No dirty search-index scope exists for this connection and stream."
            );
            return;
          }
          res.status(200).json({
            action,
            connector_instance_id: namespace.connectorInstanceId,
            dirty: true,
            object: "ref_search_index_scope_control",
            stream,
          });
        } catch (err) {
          ctx.handleError(res, err);
        }
      }
    );
  };

  register("park", ctx.parkSearchIndexDirtyScope);
  register("rearm", ctx.rearmSearchIndexDirtyScope);
}

// DELETE /_ref/connections/:connectorInstanceId — owner-session delete of one
// configured connection. Delegates to the shared `deleteConnection` cascade
// (ownership + active-run guards live in the store), emits a
// non-secret delete audit with the deletion summary, and returns the summary so
// the console can confirm what was erased. The store's typed
// `connection_run_active` / `connection_is_grouping_canonical` /
// `connector_instance_not_found` errors flow through `handleError` unchanged.
export function mountRefConnectionDelete(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.delete(
    "/_ref/connections/:connectorInstanceId",
    { contract: "refDeleteConnection" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const ownerSubjectId = ownDataOwner(req);
      const askedConnectionId = decodeURIComponent(req.params.connectorInstanceId as string);
      let connectionId: string | null = null;
      let connectorKey: string | null = null;
      try {
        const now = ctx.now ? ctx.now() : undefined;
        // `only_if_empty=true`: the owner was told there is nothing to erase, so refuse if that is no longer true.
        const summary = await ctx.deleteConnection(askedConnectionId, {
          now,
          onlyIfEmpty: req.query?.only_if_empty === "true",
          ownerSubjectId,
        });
        connectionId = summary.connection_id;
        connectorKey = ctx.canonicalConnectorKey(summary.connector_id) ?? summary.connector_id;
        ctx.invalidateConnectorSummariesCache?.();
        // Scoped, awaited dirty marking: the delete cascade removed this
        // connection from canonical state, so its maintained summary row is now
        // stale; a later reconcile drops the dirty vanished row. Instance id known.
        await ctx.markConnectorSummaryEvidenceDirty?.({
          connectorInstanceId: connectionId,
          reason: "ref delete removed the connection from canonical state",
        });
        // The data is gone; now remove the logged-in browser session. A failure
        // is reported, never a failed delete.
        const profilePurge = ctx.purgeBrowserProfile
          ? await ctx.purgeBrowserProfile({ connectorInstanceId: connectionId, connectorKey })
          : null;
        await emitConnectionControlAudit(ctx, res, {
          connectionId,
          connectorKey,
          deletionSummary: summary,
          eventType: "owner_agent.connection.delete",
          operation: "delete",
          outcome: "succeeded",
          ownerSubjectId,
          profilePurge,
        });
        res.status(200).json({
          connection_id: summary.connection_id,
          connector_id: connectorKey,
          connector_key: connectorKey,
          deleted: true,
          deleted_record_count: summary.deleted_record_count,
          deleted_stream_count: summary.deleted_stream_count,
          device_refs_cleared: summary.device_refs_cleared,
          object: "ref_connection_delete",
          ...(profilePurge ? { profile_purge: profilePurge } : {}),
          schedule_deleted: summary.schedule_deleted,
        });
      } catch (err) {
        // Refused because it holds records: a source still marked as in set-up gets its real state, so the owner is
        // asked again with the choice to keep them.
        if ((err as { code?: unknown } | null)?.code === "connection_has_records") {
          await ctx.restoreDraftWithHistory?.(askedConnectionId);
          ctx.invalidateConnectorSummariesCache?.();
        }
        await emitConnectionControlAudit(ctx, res, {
          askedConnectionId,
          connectionId,
          connectorKey,
          error: err,
          eventType: "owner_agent.connection.delete",
          operation: "delete",
          outcome: "failed",
          ownerSubjectId,
        });
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/connections/:connectorInstanceId/reactivate — owner-session
// reactivate of one revoked connection. Resolves through the shared namespace
// resolver with `allowStatuses: ['revoked']` so only a revoked instance is
// accepted (active → connector_instance_inactive → re-labeled
// connector_instance_not_revoked 409; foreign/unknown → not_found 404). Flips
// the instance from `revoked` to `active`, clears `revoked_at`, and emits a
// non-secret reactivate audit. Zero cascade: already-collected records, grants,
// schedule, and spine evidence are untouched. Credential freshness is delegated
// to the next collection run exactly as Plaid's update-mode pattern does.
export function mountRefConnectionReactivate(app: AppLike, ctx: MountRefConnectorsContext): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/reactivate",
    { contract: "refReactivateConnection" },
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const ownerSubjectId = ownDataOwner(req);
      let askedConnectionId: string | null = null;
      let connectionId: string | null = null;
      let connectorKey: string | null = null;
      try {
        const connectorInstanceId = decodeURIComponent(req.params.connectorInstanceId as string);
        askedConnectionId = connectorInstanceId;
        // Resolve with allowStatuses: ['revoked'] — ownership is verified,
        // active connections surface as connector_instance_inactive (400) which
        // we re-label as connector_instance_not_revoked (409).
        let namespace: ConnectorNamespace;
        try {
          namespace = await resolveRefConnectionNamespace(ctx, req, connectorInstanceId, {
            allowStatuses: ["revoked"],
          });
        } catch (resolveErr) {
          // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
          const code = (resolveErr as { code?: unknown })?.code;
          if (code === "connector_instance_inactive") {
            ctx.pdppError(
              res,
              409,
              "connector_instance_not_revoked",
              `Connection '${connectorInstanceId}' is not revoked; only revoked connections can be reactivated.`
            );
            return;
          }
          throw resolveErr;
        }
        connectionId = namespace.connectorInstanceId;
        connectorKey = ctx.canonicalConnectorKey(namespace.connectorId) ?? namespace.connectorId;
        const stamp = ctx.now ? ctx.now() : new Date().toISOString();
        const reactivated = await Promise.resolve(
          ctx.updateConnectorInstanceStatus(namespace.connectorInstanceId, {
            revokedAt: null,
            status: "active",
            updatedAt: stamp,
          })
        );
        ctx.invalidateConnectorSummariesCache?.();
        // Terminal-gate revision (2026-07-29): `updateConnectorInstanceStatus`
        // (-> `store.updateStatus`) now marks summary evidence dirty in the
        // SAME transaction as the status write — a separate post-hoc call
        // here would be redundant, not additive.
        await emitConnectionControlAudit(ctx, res, {
          connectionId,
          connectorKey,
          eventType: "owner_agent.connection.reactivate",
          operation: "reactivate",
          outcome: "succeeded",
          ownerSubjectId,
        });
        res.status(200).json({
          connection_id: connectionId,
          connector_id: connectorKey,
          connector_key: connectorKey,
          object: "ref_connection_reactivate",
          reactivated_at: stamp,
          status: reactivated.status ?? "active",
        });
      } catch (err) {
        await emitConnectionControlAudit(ctx, res, {
          askedConnectionId,
          connectionId,
          connectorKey,
          error: err,
          eventType: "owner_agent.connection.reactivate",
          operation: "reactivate",
          outcome: "failed",
          ownerSubjectId,
        });
        ctx.handleError(res, err);
      }
    }
  );
}
