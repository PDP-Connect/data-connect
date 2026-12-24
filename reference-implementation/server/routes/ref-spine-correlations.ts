// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the reference-only `/_ref/{traces,grants,runs}` list
// endpoints.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family`. Each `mount...` function
// registers one route at the same point in registration order where
// `server/index.js` previously registered it inline. Owner-session posture,
// query-string parsing, response envelopes, and error handling are unchanged.
//
// The canonical `ref.spine.correlations.list` operation (see
// `operations/ref-spine-correlations-list`) owns the envelope shape; this
// adapter owns owner-auth, query-string parsing, and error→HTTP mapping.

import {
  executeRefSpineCorrelationsList,
  type RefSpineCorrelationFilters,
  type RefSpineCorrelationKind,
  type RefSpineCorrelationPage,
} from "../../operations/ref-spine-correlations-list/index.ts";
import { approvalDeletionReceiptWords, approvalEndingReason, approvalSentenceName } from "../../vendor/display/src/identity/approval-words.ts";
import { isInternalConnectorId } from "../connector-key.ts";
import { ownPersonScope, type PersonScope } from "../person-scope.ts";
import { ownDataOwner, type ReadAuthority } from "../read-authority.ts";
import type { OwnerGrantLifecycle } from "../stores/grant-lifecycle-storage.ts";
import type { MiddlewareHandler } from "./_route-contract.ts";

// Express-shaped surface, structurally typed to avoid pulling in the
// transport's `.js` ambient types. Matches the pattern established in
// `server/routes/root-and-discovery.ts`.

interface RouteRequest {
  readonly readAuthority?: ReadAuthority;
  readonly query: Readonly<Record<string, unknown>>;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown;

interface AppLike {
  get: (path: string, ...handlers: (MiddlewareHandler | RouteHandler)[]) => AppLike;
}

export interface MountRefSpineCorrelationsContext {
  // Canonicalize an owner-supplied connector id (registry URL or legacy
  // alias) to the canonical connector key the spine stores `source_id`
  // under. Returns `null` for unrecognized ids; callers fall back to the
  // raw value. Mirrors the threading in `server/routes/ref-connectors.ts`.
  canonicalConnectorKey: (value: string | null | undefined) => string | null;
  handleError: (res: unknown, err: unknown) => void;
  listSpineCorrelations: (
    kind: RefSpineCorrelationKind,
    filters: RefSpineCorrelationFilters,
    subjectId: string
  ) => Promise<RefSpineCorrelationPage> | RefSpineCorrelationPage;
  /** What is recorded about the listed grants' endings and deletion requests, for the person who gave them. */
  readOwnerGrantLifecycles: (
    grantIds: readonly string[],
    owner: PersonScope
  ) => Promise<ReadonlyMap<string, OwnerGrantLifecycle>>;
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
}

// `parseListFilters` matches the inline closure that previously lived in
// `buildAsApp`. Filters are forwarded opaquely to the operation, which
// forwards them to `listSpineCorrelations`. Keeping parsing here (host
// adapter) preserves the operation's free-form filter bag contract.
function parseListFilters(
  query: Readonly<Record<string, unknown>>,
  canonicalConnectorKey: MountRefSpineCorrelationsContext["canonicalConnectorKey"]
): RefSpineCorrelationFilters {
  const rawConnectorId = query.connector_id;
  const trimmedConnectorId = typeof rawConnectorId === "string" && rawConnectorId.trim() ? rawConnectorId.trim() : null;
  // Canonicalize the owner-supplied connector_id filter so a URL-shaped value
  // (e.g. https://registry.pdpp.dev/connectors/spotify) matches the canonical
  // key the spine stamps `source_id` under. Accept the legacy alias at the
  // boundary, then compare canonically — mirroring the `/_ref/connections`
  // filter in `server/routes/ref-connectors.ts`. Spine `source_id` filtering
  // is exact-match (see `lib/spine.ts`), so without this a URL-shaped filter
  // silently returns zero rows.
  const legacyConnectorId = trimmedConnectorId
    ? (canonicalConnectorKey(trimmedConnectorId) ?? trimmedConnectorId)
    : null;
  return {
    clientId: query.client_id,
    cursor: query.cursor,
    grantId: query.grant_id,
    limit: query.limit,
    q: query.q,
    since: query.since,
    sourceId: query.source_id || legacyConnectorId || undefined,
    sourceKind: query.source_kind || (legacyConnectorId ? "connector" : undefined),
    status: query.status,
    until: query.until,
  };
}

function mountKind(
  app: AppLike,
  ctx: MountRefSpineCorrelationsContext,
  path: string,
  kind: RefSpineCorrelationKind
): void {
  app.get(path, ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: RouteRequest, res: RouteResponse) => {
    try {
      const envelope = await executeRefSpineCorrelationsList(
        { filters: parseListFilters(req.query, ctx.canonicalConnectorKey), kind },
        {
          isInternalConnectorId,
          listSpineCorrelations: (k, filters) => ctx.listSpineCorrelations(k, filters, ownDataOwner(req)),
        }
      );
      if (kind !== "grant") {
        res.json(envelope);
        return;
      }
      // `status` above is the last activity; `lifecycle` is whether access has ended and how far a deletion request got.
      const lifecycles = await ctx.readOwnerGrantLifecycles(
        envelope.data.flatMap((entry) => entry.grant_id ?? []),
        ownPersonScope(req)
      );
      res.json({
        ...envelope,
        data: envelope.data.map((entry) => {
          const lifecycle = lifecycles.get(entry.grant_id ?? "");
          const cause = lifecycle?.read_state === "expired" ? "expired" : lifecycle?.ended_by ?? null;
          // The name an app gives itself is not stated as a fact here, so the sentence says "This app".
          return { ...entry, lifecycle: lifecycle && {
            ...lifecycle,
            ending_reason: lifecycle.ended_at === null ? null : approvalEndingReason(cause, null, lifecycle.ended_reason),
            ...(lifecycle.erasure && { statements: approvalDeletionReceiptWords(approvalSentenceName(null), lifecycle.erasure) }),
          } || null };
        }),
      });
    } catch (err) {
      ctx.handleError(res, err);
    }
  });
}

// Spine correlation list routes delegate envelope assembly to the canonical
// `ref.spine.correlations.list` operation. The host adapter retains
// ownership of owner-auth, query-string parsing, and error→HTTP mapping;
// the operation owns response shape (per-kind discriminators, pagination
// fields, and live-bearer redaction on timelines). See
// openspec/changes/mount-ref-spine-operations.

export function mountRefTraces(app: AppLike, ctx: MountRefSpineCorrelationsContext): void {
  mountKind(app, ctx, "/_ref/traces", "trace");
}

export function mountRefGrants(app: AppLike, ctx: MountRefSpineCorrelationsContext): void {
  mountKind(app, ctx, "/_ref/grants", "grant");
}

export function mountRefRuns(app: AppLike, ctx: MountRefSpineCorrelationsContext): void {
  mountKind(app, ctx, "/_ref/runs", "run");
}
