// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the AS grant-revoke route family.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` section 6 continuation.
//
// Covers:
//   POST /grants/:grantId/revoke  — RFC 9396 / PDPP grant revocation
//
// The `requireRevokeAuth` middleware is also extracted here because it is
// solely a gate for this one route and has no callers in index.js after the
// move.
//
// Auth posture: custom `requireRevokeAuth` middleware — accepts an owner bearer
// for a grant of its own person only (any other grant, an admin's bearer
// included, answers 403, the same as a grant that does not exist) OR the
// client bearer whose grant_id matches the URL param. Token-level
// expired/revoked bearers are rejected; grant-state inactive bearers whose
// grant_id matches are accepted (so a holder can revoke their own
// malformed/expired grant).
//
// Post-revoke side effects: client-event-subscription rows are transitioned
// to `disabled_revoked` and a fire-and-forget delivery tick is kicked off.
// Failures in this hook MUST NOT affect the revoke HTTP response.
//
// Canonical operation:
//   operations/as-grant-revoke/index.ts  → owns envelope, trace_id surface
//   operations/as-client-event-subscriptions/index.ts → owns side-effect

import { bearerToken } from "../../lib/bearer-token.ts";
import { executeApplyGrantRevoke } from "../../operations/as-client-event-subscriptions/index.ts";
import type { AsGrantRevokeOutput } from "../../operations/as-grant-revoke/index.ts";
import { executeAsGrantRevoke } from "../../operations/as-grant-revoke/index.ts";
import { personScopeFromOwnerToken } from "../person-scope.ts";
import { readOwnerGrantLifecycles } from "../stores/grant-lifecycle-storage.ts";
import type { PdppErrorFn, RouteArg } from "./_route-contract.ts";

interface RouteRequest {
  readonly body?: unknown;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly params: Readonly<Record<string, string>>;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
}

type NextFn = () => void;
type MiddlewareFn = (req: RouteRequest & { tokenInfo?: unknown }, res: RouteResponse, next: NextFn) => Promise<void>;
type RouteHandler = (req: RouteRequest & { tokenInfo?: unknown }, res: RouteResponse) => Promise<unknown>;

interface AppLike {
  post: (path: string, ...args: RouteArg<RouteHandler | MiddlewareFn>[]) => AppLike;
}

interface IntrospectInfo {
  readonly active?: boolean;
  readonly grant_id?: string;
  readonly inactive_reason?: string;
  readonly pdpp_token_kind?: string;
  readonly subject_id?: string | null;
}

export interface MountAsGrantRevokeContext {
  /** Transitions client-event-subscription rows for the revoked grant. */
  applyGrantRevokeSideEffects: (grantId: string) => Promise<void>;
  /** Ensures/returns a request-id header on `res`. Delegated to `ensureRequestId`. */
  ensureRequestId: (res: unknown) => string;
  handleError: (res: unknown, err: unknown) => void;
  /** The person a grant belongs to, or null when no such grant exists. */
  getGrantSubjectId: (grantId: string) => Promise<string | null>;
  /** Introspects a bearer token for auth checks in the middleware. */
  introspect: (token: string) => Promise<IntrospectInfo>;
  logger?: { warn?: (obj: Record<string, unknown>, msg: string) => void };
  pdppError: PdppErrorFn;
  readSavedAnswers?: typeof readOwnerGrantLifecycles;
  /** Revokes the grant row, returns trace_id for header propagation. */
  revokeGrant: (
    grantId: string,
    context: { request_id: string; ownerErasureSubjectId?: string }
  ) => Promise<{ trace_id?: string | null; [extra: string]: unknown }>;
  setReferenceTraceId: (res: unknown, traceId: string) => void;
}

const ENDING_DISPOSITION_REQUIRED = "Say whether the app may keep the data or must delete it: pdpp_disposition is keep or delete.";

// Token-level inactive reasons: the bearer string itself is bad (not just the
// grant state). These always yield 401 regardless of grant_id match.
const TOKEN_LEVEL_INACTIVE = new Set(["token_revoked", "token_expired", "fresh_consent_required"]);

type RevokeAuthDecision = { allow: true } | { allow: false; status: number; code: string; message: string };

// One answer for "that grant is not yours" and "no such grant", so a signed-in person
// cannot probe which grant ids exist on the install.
const GRANT_NOT_YOURS: RevokeAuthDecision = {
  allow: false,
  code: "permission_error",
  message: "Not permitted to revoke this grant",
  status: 403,
};

// An owner bearer acts for one person and may revoke that person's grants only. Admins get no
// exception: no route lets anyone end another person's app access, and the revoke event records
// the server, not the admin, as actor. Any other grant gets GRANT_NOT_YOURS.
async function resolveOwnerRevokeDecision(
  info: IntrospectInfo,
  grantId: string,
  ctx: Pick<MountAsGrantRevokeContext, "getGrantSubjectId">
): Promise<RevokeAuthDecision> {
  const tokenSubject = typeof info.subject_id === "string" && info.subject_id.length > 0 ? info.subject_id : null;
  if (!tokenSubject) {
    return GRANT_NOT_YOURS;
  }
  if ((await ctx.getGrantSubjectId(grantId)) === tokenSubject) {
    return { allow: true };
  }
  return GRANT_NOT_YOURS;
}

async function resolveRevokeAuthDecision(
  info: IntrospectInfo,
  grantId: string,
  ctx: Pick<MountAsGrantRevokeContext, "getGrantSubjectId">
): Promise<RevokeAuthDecision> {
  if (!info || (info.active === false && !info.inactive_reason)) {
    return { allow: false, code: "authentication_error", message: "Invalid or expired token", status: 401 };
  }
  if (info.active === false && TOKEN_LEVEL_INACTIVE.has(info.inactive_reason ?? "")) {
    return { allow: false, code: "authentication_error", message: "Invalid or expired token", status: 401 };
  }
  if (info.pdpp_token_kind === "owner") {
    return await resolveOwnerRevokeDecision(info, grantId, ctx);
  }
  if (info.pdpp_token_kind === "client" || (info.active === false && info.grant_id)) {
    if (info.grant_id && info.grant_id === grantId) {
      return { allow: true };
    }
    return { allow: false, code: "permission_error", message: "Client token is not bound to this grant", status: 403 };
  }
  return { allow: false, code: "permission_error", message: "Token kind not permitted to revoke", status: 403 };
}

function buildRequireRevokeAuth(ctx: MountAsGrantRevokeContext): MiddlewareFn {
  // Accepts:
  //   1. Owner bearer (pdpp_token_kind === 'owner') — may revoke a grant of its own
  //      person only.
  //   2. Client bearer whose grant_id matches the URL :grantId — may revoke
  //      its own grant even when the grant-state is inactive (but NOT when the
  //      token itself is revoked/expired).
  // Rejects everything else with 401/403.
  return async (req, res, next) => {
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      ctx.pdppError(res, 401, "authentication_error", "Missing Bearer token");
      return;
    }
    let info: IntrospectInfo;
    try {
      info = await ctx.introspect(token);
    } catch {
      ctx.pdppError(res, 401, "authentication_error", "Invalid or expired token");
      return;
    }
    const grantId = req.params.grantId as string;
    let decision: RevokeAuthDecision;
    try {
      decision = await resolveRevokeAuthDecision(info, grantId, ctx);
    } catch (err) {
      ctx.handleError(res, err);
      return;
    }
    if (!decision.allow) {
      ctx.pdppError(res, decision.status, decision.code, decision.message);
      return;
    }
    req.tokenInfo = info;
    next();
  };
}

export function mountAsGrantRevoke(app: AppLike, ctx: MountAsGrantRevokeContext): void {
  const requireRevokeAuth = buildRequireRevokeAuth(ctx);

  const handler: RouteHandler = async (req, res) => {
    try {
      const requestId = ctx.ensureRequestId(res) as string;
      const grantId = req.params.grantId as string;
      const body = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
        ? req.body as Record<string, unknown> : {};
      const disposition = Object.hasOwn(body, "pdpp_disposition") ? body.pdpp_disposition : undefined;
      if (disposition !== undefined && disposition !== "keep" && disposition !== "delete") {
        ctx.pdppError(res, 400, "invalid_request", "Invalid grant disposition");
        return;
      }
      const owner = req.tokenInfo as IntrospectInfo | undefined;
      if (owner?.pdpp_token_kind === "owner" && disposition === undefined) {
        ctx.pdppError(res, 400, "invalid_request", ENDING_DISPOSITION_REQUIRED);
        return;
      }
      if (disposition === "delete" && (owner?.pdpp_token_kind !== "owner" || !owner.subject_id)) {
        ctx.pdppError(res, 403, "permission_error", "Only the owner may request erasure on this route");
        return;
      }
      if (disposition === "delete" && Object.hasOwn(body, "reported_at")) {
        ctx.pdppError(res, 400, "invalid_request", "An owner erasure request does not report client receipt");
        return;
      }
      const ownerErasureSubjectId = disposition === "delete" ? owner?.subject_id ?? undefined : undefined;
      const output: AsGrantRevokeOutput = await executeAsGrantRevoke(
        { grantId, requestId, endedBy: owner?.pdpp_token_kind === "owner" ? "owner" : "client", ...(ownerErasureSubjectId === undefined ? {} : { ownerErasureSubjectId }), ownerKeeps: disposition === "keep" && owner?.pdpp_token_kind === "owner" },
        {
          revokeGrant: ctx.revokeGrant,
          readCommittedInstruction: async (id) => {
            const scope = personScopeFromOwnerToken({ tokenInfo: owner ?? null });
            const answers = await (ctx.readSavedAnswers ?? readOwnerGrantLifecycles)([id], scope);
            const erasure = answers.get(id)?.erasure;
            return erasure ? {
              instruction_id: erasure.instruction_id,
              accepted_at: erasure.requested_at,
              effective_at: erasure.effective_at,
            } : undefined;
          },
          onReceiptReadFailed: error => ctx.logger?.warn?.(
            { error_class: error instanceof Error ? error.name : typeof error },
            "access ended but the deletion receipt could not be read"
          ),
        }
      );
      if (output.traceId) {
        ctx.setReferenceTraceId(res, output.traceId);
      }
      // Apply client-event-subscription grant-revoke side effects after the
      // grant row has transitioned. Failures here MUST NOT leak through to
      // the revoke envelope or retroactively undo the revocation.
      try {
        await ctx.applyGrantRevokeSideEffects(grantId);
      } catch (hookErr) {
        const e = hookErr as { message?: string } | null;
        ctx.logger?.warn?.({ err: String(e?.message ?? hookErr) }, "client-event-subscriptions: revoke hook failed");
      }
      res.json(output.envelope);
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "grant_lifecycle_history_unavailable") {
        res.setHeader("Retry-After", "60");
        ctx.pdppError(res, 503, "temporarily_unavailable", "Grant lifecycle history is unavailable");
        return;
      }
      ctx.handleError(res, err);
    }
  };

  app.post(
    "/grants/:grantId/revoke",
    { contract: "revokeGrant" } as RouteArg<RouteHandler | MiddlewareFn>,
    requireRevokeAuth as RouteArg<RouteHandler | MiddlewareFn>,
    handler
  );
}

/** Builds the `applyGrantRevokeSideEffects` capability for injection into ctx. */
export function buildApplyGrantRevokeSideEffects(deps: {
  getDeliveryWorker: () => { tick: () => Promise<void> };
  getStore: () => {
    dropQueuedForSubscription: unknown;
    enqueueEvent: unknown;
    listSubscriptionsByGrant: unknown;
    updateStatus: unknown;
  };
}): (grantId: string) => Promise<void> {
  return async (grantId: string) => {
    await executeApplyGrantRevoke(grantId, {
      nowIso: () => new Date().toISOString(),
      store: deps.getStore() as Parameters<typeof executeApplyGrantRevoke>[1]["store"],
    });
    deps
      .getDeliveryWorker()
      .tick()
      .catch(() => {
        /* surfaced via attempt log */
      });
  };
}
