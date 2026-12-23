// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the reference-only `/_ref/grant-packages` and
// `/_ref/event-subscriptions` route families.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family`. Each `mount...` function
// registers one route at the same point in registration order where
// `server/index.js` previously registered it inline. Owner-session posture,
// contract metadata, response envelopes, status codes, error mapping, and
// query-string parsing are unchanged.

import type {
  ClientEventSubscriptionStore,
  SubscriptionRow,
} from "../../operations/as-client-event-subscriptions/index.ts";
import {
  executeRefClientEventSubscriptionsDisable,
  RefClientEventSubscriptionsDisableInvalidRequestError,
  RefClientEventSubscriptionsDisableNotFoundError,
} from "../../operations/ref-client-event-subscriptions-disable/index.ts";
import {
  executeRefClientEventSubscriptionsGet,
  RefClientEventSubscriptionsNotFoundError,
} from "../../operations/ref-client-event-subscriptions-get/index.ts";
import { executeRefClientEventSubscriptionsList } from "../../operations/ref-client-event-subscriptions-list/index.ts";
import { jsonObject } from "../../lib/app-access.ts";
import { ENDING_DISPOSITION_REQUIRED } from "../../lib/remove-app-access.ts";
import { accessHistoryDurability } from "../access-history-durability.ts";
import { isPostgresStorageBackend } from "../postgres-storage.ts";
import { type PersonScope, ownPersonScope } from "../person-scope.ts";
import { ownDataOwner, type ReadAuthority } from "../read-authority.ts";
import type {
  ListAllSubscriptionsFilters,
  SubscriptionAttemptRow,
  SubscriptionSummaryRow,
} from "../stores/client-event-subscription-store.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

interface RouteRequest {
  readonly readAuthority?: ReadAuthority;
  readonly body?: unknown;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

function subscriptionIdFromParams(params: Readonly<Record<string, string>>): string {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  return params.subscription_id ?? params.id ?? "";
}

// /_ref/grant-packages

export interface GrantPackageChild {
  readonly added_at: string;
  readonly grant_id: string;
  readonly grant_status: string;
  readonly member_status: string;
  readonly revoked_at: string | null;
  readonly source: string | null;
}

export interface GrantPackageSummaryRow {
  readonly approved_at: string | null;
  readonly children: readonly GrantPackageChild[];
  readonly client_id: string;
  readonly created_at: string;
  readonly member_count: number;
  readonly package_id: string;
  readonly parent_package_id: string | null;
  /**
   * Raw `grant_packages.status`. `status` above is the DERIVED lifecycle
   * (active / expired / revoked) and is what gets serialized to owners; this
   * one is for decisions that must not treat "expired" as "already revoked".
   */
  readonly persisted_status: string;
  readonly revoked_at: string | null;
  readonly scenario_id: string | null;
  readonly status: string;
  readonly subject_id: string;
  readonly trace_id: string | null;
}

export interface CumulativeClientPackage {
  readonly approved_at: string | null;
  readonly created_at: string;
  readonly member_count: number;
  readonly package_id: string;
  readonly parent_package_id: string | null;
  readonly revoked_at: string | null;
  readonly status: string;
}

export interface CumulativeClientChild {
  readonly added_at: string;
  readonly grant_id: string;
  readonly grant_status: string;
  readonly member_status: string;
  readonly package_id: string;
  readonly revoked_at: string | null;
  readonly source: string | null;
}

export interface CumulativeClientAccess {
  readonly active_child_count: number;
  readonly children: readonly CumulativeClientChild[];
  readonly client_id: string;
  readonly package_count: number;
  readonly packages: readonly CumulativeClientPackage[];
  readonly root_package_id: string;
  readonly subject_id: string;
}

export interface GrantPackageListPage {
  readonly data: readonly GrantPackageSummaryRow[];
  readonly has_more: boolean;
  readonly limit: number;
  readonly next_cursor: string | null;
}

export interface GrantPackageRevokeFailure {
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
  readonly grant_id: string;
}

export interface GrantPackageRevokeResult {
  readonly not_revoked_child_grants: readonly GrantPackageRevokeFailure[];
  readonly package_id: string;
  readonly revoked_at: string | null;
  readonly revoked_child_grants: readonly string[];
  readonly status: "revoked" | "partial_failure";
}

export interface MountRefGrantsContext {
  // grant-packages substrate
  readonly countGrantPackagesForOwner: (scope: PersonScope) => Promise<number> | number;
  readonly getClientEventSubscriptionStore: () => ClientEventSubscriptionStore;
  readonly getCumulativeClientAccessForPackage: (id: string, scope: PersonScope) => Promise<CumulativeClientAccess | null>;
  readonly getGrantPackageForOwner: (id: string, scope: PersonScope) => Promise<GrantPackageSummaryRow | null>;
  readonly getSubscriptionSummary: (subscriptionId: string, subjectId: string) => Promise<SubscriptionSummaryRow | null>;
  readonly handleError: (res: unknown, err: unknown) => void;
  // event-subscriptions substrate
  readonly listAllSubscriptions: (filters: ListAllSubscriptionsFilters) => Promise<readonly SubscriptionRow[]>;
  readonly listAttemptsForSubscription: (
    subscriptionId: string,
    limit: number
  ) => Promise<readonly SubscriptionAttemptRow[]>;
  readonly listGrantPackagesForOwner: (query: {
    limit: number;
    cursor: string | null;
    scope: PersonScope;
  }) => Promise<GrantPackageListPage>;
  readonly nowIso: () => string;
  readonly pdppError: PdppErrorFn;
  readonly requireOwnerSession: MiddlewareHandler;
  readonly requireReadAuthority: MiddlewareHandler;
  readonly revokeGrantPackage: (
    id: string,
    opts: { endedBy: "owner"; request_id?: string; ownerErasureSubjectId?: string }
  ) => Promise<GrantPackageRevokeResult>;
}

// Preserves the original inline validation, error codes, and defaults.
function parseGrantPackageListQuery(query: Readonly<Record<string, unknown>>): {
  limit: number;
  cursor: string | null;
} {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  const rawLimit = query?.limit;
  let limit = 50;
  if (rawLimit !== undefined && rawLimit !== null) {
    const parsed = Number.parseInt(String(rawLimit), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      const err = Object.assign(new Error(`limit must be a positive integer (got "${rawLimit}")`), {
        code: "invalid_request",
        param: "limit",
      });
      throw err;
    }
    if (parsed > 200) {
      const err = Object.assign(new Error("limit exceeds maximum 200"), {
        code: "invalid_request",
        param: "limit",
      });
      throw err;
    }
    limit = parsed;
  }
  return {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    cursor: typeof query?.cursor === "string" && (query.cursor as string).length > 0 ? (query.cursor as string) : null,
    limit,
  };
}

// GET /_ref/grant-packages
export function mountRefGrantPackagesList(app: AppLike, ctx: MountRefGrantsContext): void {
  app.get("/_ref/access-history-durability", ctx.requireOwnerSession, (_req: RouteRequest, res: RouteResponse) =>
    res.json(accessHistoryDurability(isPostgresStorageBackend() ? "postgres" : "sqlite")));

  app.get("/_ref/grant-packages", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: RouteRequest, res: RouteResponse) => {
    try {
      const page = await ctx.listGrantPackagesForOwner({ ...parseGrantPackageListQuery(req.query), scope: ownPersonScope(req) });
      res.json({
        data: page.data.map((pkg) => ({
          approved_at: pkg.approved_at,
          client_id: pkg.client_id,
          created_at: pkg.created_at,
          member_count: pkg.member_count,
          object: "grant_package_summary",
          package_id: pkg.package_id,
          parent_package_id: pkg.parent_package_id,
          revoked_at: pkg.revoked_at,
          status: pkg.status,
          subject_id: pkg.subject_id,
        })),
        has_more: page.has_more,
        limit: page.limit,
        next_cursor: page.next_cursor,
        object: "list",
      });
    } catch (err) {
      ctx.handleError(res, err);
    }
  });
}

// GET /_ref/grant-packages/count
//
// Cheap total count so the owner-console overview can show grant-package
// presence/count without paging the full list. Registered before the
// `/:id` route so "count" is never captured as a package id.
export function mountRefGrantPackagesCount(app: AppLike, ctx: MountRefGrantsContext): void {
  app.get("/_ref/grant-packages/count", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: RouteRequest, res: RouteResponse) => {
    try {
      const count = await ctx.countGrantPackagesForOwner(ownPersonScope(req));
      res.json({ count, object: "grant_package_count" });
    } catch (err) {
      ctx.handleError(res, err);
    }
  });
}

// GET /_ref/grant-packages/:id
export function mountRefGrantPackagesGet(app: AppLike, ctx: MountRefGrantsContext): void {
  app.get("/_ref/grant-packages/:id", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: RouteRequest, res: RouteResponse) => {
    try {
      // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
      const id = req.params.id ?? "";
      const pkg = await ctx.getGrantPackageForOwner(id, ownPersonScope(req));
      if (!pkg) {
        ctx.pdppError(res, 404, "not_found", `grant package not found: ${id}`);
        return;
      }
      res.json({
        approved_at: pkg.approved_at,
        children: pkg.children.map((child) => ({
          added_at: child.added_at,
          grant_id: child.grant_id,
          grant_status: child.grant_status,
          member_status: child.member_status,
          object: "grant_package_child",
          revoked_at: child.revoked_at,
          source: child.source,
        })),
        client_id: pkg.client_id,
        created_at: pkg.created_at,
        member_count: pkg.member_count,
        object: "grant_package",
        package_id: pkg.package_id,
        parent_package_id: pkg.parent_package_id,
        // The raw column, alongside the derived `status`. A client deciding
        // whether to OFFER revocation needs "has this been revoked?", which is
        // not the same question as "what is this package's lifecycle?" — an
        // expired package has not been revoked and is still revokable (the
        // revoke route itself guards on this same field, below). Without it a
        // console gating on `status === "active"` silently drops the owner's
        // revoke control the moment a deadline passes.
        persisted_status: pkg.persisted_status,
        revoked_at: pkg.revoked_at,
        scenario_id: pkg.scenario_id,
        status: pkg.status,
        subject_id: pkg.subject_id,
        trace_id: pkg.trace_id,
      });
    } catch (err) {
      ctx.handleError(res, err);
    }
  });
}

// GET /_ref/grant-packages/:id/cumulative
//
// Cumulative per-client view across the lineage of incremental add-source
// packages linked by `parent_package_id`. Resolves the lineage root, walks
// the tree, and returns the union of child grants the client currently holds.
// Reference-experimental, owner-session-gated. Lineage is grouping/audit
// metadata only — every child grant remains independently revocable and
// `parent_package_id` carries no source authority.
export function mountRefGrantPackagesCumulative(app: AppLike, ctx: MountRefGrantsContext): void {
  app.get(
    "/_ref/grant-packages/:id/cumulative",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        const id = req.params.id ?? "";
        const view = await ctx.getCumulativeClientAccessForPackage(id, ownPersonScope(req));
        if (!view) {
          ctx.pdppError(res, 404, "not_found", `grant package not found: ${id}`);
          return;
        }
        res.json({
          active_child_count: view.active_child_count,
          children: view.children.map((child) => ({
            added_at: child.added_at,
            grant_id: child.grant_id,
            grant_status: child.grant_status,
            member_status: child.member_status,
            object: "grant_package_child",
            package_id: child.package_id,
            revoked_at: child.revoked_at,
            source: child.source,
          })),
          client_id: view.client_id,
          experimental: "reference.batch_consent.v1",
          object: "grant_package_cumulative_view",
          package_count: view.package_count,
          packages: view.packages.map((pkg) => ({
            approved_at: pkg.approved_at,
            created_at: pkg.created_at,
            member_count: pkg.member_count,
            object: "grant_package_lineage_member",
            package_id: pkg.package_id,
            parent_package_id: pkg.parent_package_id,
            revoked_at: pkg.revoked_at,
            status: pkg.status,
          })),
          root_package_id: view.root_package_id,
          subject_id: view.subject_id,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/grant-packages/:id/revoke
export function mountRefGrantPackagesRevoke(app: AppLike, ctx: MountRefGrantsContext): void {
  app.post(
    "/_ref/grant-packages/:id/revoke",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        const id = req.params.id ?? "";
        const scope = ownPersonScope(req);
        const pkg = await ctx.getGrantPackageForOwner(id, scope);
        if (!pkg) {
          ctx.pdppError(res, 404, "not_found", `grant package not found: ${id}`);
          return;
        }
        const disposition = jsonObject(req.body).pdpp_disposition;
        if (disposition !== "keep" && disposition !== "delete") {
          ctx.pdppError(res, 400, "invalid_request", ENDING_DISPOSITION_REQUIRED, "pdpp_disposition");
          return;
        }
        // Deliberately the PERSISTED status, not the reported one. `status`
        // is now a derived lifecycle that reads 'expired' once the deadline
        // passes (see server/grant-lifecycle.ts), but an expired package has
        // not been revoked and must stay revokable: revocation is durable and
        // still cascades to child grants, tokens, and members. Only a real
        // prior revocation is `already_revoked`.
        if (pkg.persisted_status !== "active") {
          ctx.pdppError(res, 409, "already_revoked", `grant package ${id} is already ${pkg.persisted_status}`);
          return;
        }
        const xRequestId = req.headers["x-request-id"];
        const result = await ctx.revokeGrantPackage(id, {
          endedBy: "owner",
          ...(typeof xRequestId === "string" ? { request_id: xRequestId } : {}),
          ...(disposition === "delete" ? { ownerErasureSubjectId: scope.personId } : { ownerKeepGrantIds: "all" as const }),
        });
        const after = await ctx.getGrantPackageForOwner(id, scope);
        const body = {
          not_revoked_child_count: result.not_revoked_child_grants.length,
          not_revoked_child_grants: result.not_revoked_child_grants,
          object: "grant_package_revoke_result",
          package_id: id,
          revoked_at: result.revoked_at ?? after?.revoked_at ?? null,
          revoked_child_count: result.revoked_child_grants.length,
          revoked_child_grants: result.revoked_child_grants,
          status: result.status,
        };
        if (result.status === "partial_failure") {
          res.status(500).json(body);
          return;
        }
        res.json(body);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// /_ref/event-subscriptions

// GET /_ref/event-subscriptions
export function mountRefEventSubscriptionsList(app: AppLike, ctx: MountRefGrantsContext): void {
  app.get(
    "/_ref/event-subscriptions",
    { contract: "refListEventSubscriptions" } as RouteArg<RouteHandler>,
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const envelope = await executeRefClientEventSubscriptionsList(
          {
            clientId: typeof req.query.client_id === "string" ? req.query.client_id : null,
            grantId: typeof req.query.grant_id === "string" ? req.query.grant_id : null,
            status: typeof req.query.status === "string" ? req.query.status : null,
          },
          {
            getSubscriptionSummary: (id) => ctx.getSubscriptionSummary(id, ownDataOwner(req)),
            listAllSubscriptions: (filters) => ctx.listAllSubscriptions({ ...filters, subjectId: ownDataOwner(req) }),
          }
        );
        res.json(envelope);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}

// GET /_ref/event-subscriptions/:subscription_id
export function mountRefEventSubscriptionsGet(app: AppLike, ctx: MountRefGrantsContext): void {
  app.get(
    "/_ref/event-subscriptions/:subscription_id",
    { contract: "refGetEventSubscription" } as RouteArg<RouteHandler>,
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const detail = await executeRefClientEventSubscriptionsGet(subscriptionIdFromParams(req.params), {
          getSubscriptionSummary: (id) => ctx.getSubscriptionSummary(id, ownDataOwner(req)),
          listAttemptsForSubscription: ctx.listAttemptsForSubscription,
        });
        res.json(detail);
      } catch (err) {
        if (err instanceof RefClientEventSubscriptionsNotFoundError) {
          ctx.pdppError(res, 404, (err as { code: string }).code, (err as Error).message);
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}

// POST /_ref/event-subscriptions/:subscription_id/disable
export function mountRefEventSubscriptionsDisable(app: AppLike, ctx: MountRefGrantsContext): void {
  app.post(
    "/_ref/event-subscriptions/:subscription_id/disable",
    { contract: "refDisableEventSubscription" } as RouteArg<RouteHandler>,
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const body = req.body as Record<string, unknown> | null | undefined;
        const reason = body && typeof body === "object" && typeof body.reason === "string" ? body.reason : null;
        const subscriptionId = subscriptionIdFromParams(req.params);
        if (!(await ctx.getSubscriptionSummary(subscriptionId, ownDataOwner(req)))) {
          throw new RefClientEventSubscriptionsDisableNotFoundError(subscriptionId);
        }
        const out = await executeRefClientEventSubscriptionsDisable(
          { reason, subscriptionId },
          { nowIso: ctx.nowIso, store: ctx.getClientEventSubscriptionStore() }
        );
        const detail = await executeRefClientEventSubscriptionsGet(out.subscriptionId, {
          getSubscriptionSummary: (id) => ctx.getSubscriptionSummary(id, ownDataOwner(req)),
          listAttemptsForSubscription: ctx.listAttemptsForSubscription,
        });
        res.json(detail);
      } catch (err) {
        if (err instanceof RefClientEventSubscriptionsDisableNotFoundError) {
          ctx.pdppError(res, 404, (err as { code: string }).code, (err as Error).message);
          return;
        }
        if (err instanceof RefClientEventSubscriptionsDisableInvalidRequestError) {
          ctx.pdppError(res, 400, (err as { code: string }).code, (err as Error).message);
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );
}
