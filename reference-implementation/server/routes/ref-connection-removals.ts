// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Owner-session routes for what a source removed from its lists (server/source-removals.ts):
//
//   GET  /_ref/connections/:connectorInstanceId/removals             the notices, and 30 days of removals
//   POST /_ref/connections/:connectorInstanceId/removals/bring-back  body { list, from, to }, as the GET named them
//   POST /_ref/connections/:connectorInstanceId/removals/confirm     body { list, to }, as the GET named them: "That's right"
//
// The answers name lists, numbers and days, never a record or its content.

import { ownPersonScope, type PersonScope } from "../person-scope.ts";
import type { ReadAuthority } from "../read-authority.ts";
import type { SourceRemovals } from "../source-removals.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

interface RouteRequest {
  readonly body?: unknown;
  readonly params: Readonly<Record<string, string>>;
  readonly readAuthority?: ReadAuthority;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => void;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

interface ConnectorNamespace {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
}

export interface MountRefConnectionRemovalsContext {
  bringBackRemovals: (
    scope: PersonScope,
    target: { readonly connector_id: string; readonly connector_instance_id: string },
    range: { readonly from: string; readonly stream: string; readonly to: string },
    now: string
  ) => Promise<number>;
  confirmRemovals: (
    scope: PersonScope,
    list: { readonly connectorInstanceId: string; readonly stream: string },
    now: string
  ) => Promise<void>;
  handleError: (res: unknown, err: unknown) => void;
  now?: () => string;
  pdppError: PdppErrorFn;
  readSourceRemovals: (scope: PersonScope, connectorInstanceId: string, now: string) => Promise<SourceRemovals>;
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
  resolveOwnerConnectorNamespace: (
    req: unknown,
    connectorId: string | null,
    options?: {
      readonly allowDefaultAccount?: boolean;
      readonly allowStatuses?: readonly string[];
      readonly connectorInstanceId?: string | null;
      readonly ownerSubjectId?: string;
    }
  ) => Promise<ConnectorNamespace>;
}

/** An instant exactly as this server writes it, so that comparing the texts compares the times. */
function isServerInstant(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

function listName(body: Record<string, unknown>): string | null {
  return typeof body.list === "string" && body.list.length > 0 ? body.list : null;
}

export function mountRefConnectionRemovals(app: AppLike, ctx: MountRefConnectionRemovalsContext): void {
  const now = () => (ctx.now ? ctx.now() : new Date().toISOString());

  // A source whose access has ended can still show what it removed; nothing can be saved to it.
  const resolveSource = async (req: RouteRequest, allowStatuses: readonly string[]) => {
    const scope = ownPersonScope(req);
    const source = await ctx.resolveOwnerConnectorNamespace(req, null, {
      allowDefaultAccount: false,
      allowStatuses,
      connectorInstanceId: decodeURIComponent(req.params.connectorInstanceId as string),
      ownerSubjectId: scope.personId,
    });
    return { scope, source };
  };

  app.get(
    "/_ref/connections/:connectorInstanceId/removals",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const { scope, source } = await resolveSource(req, ["active", "paused", "revoked"]);
        const { notices, removals } = await ctx.readSourceRemovals(scope, source.connectorInstanceId, now());
        res.setHeader?.("Cache-Control", "private, no-store");
        return res.json({
          connection_id: source.connectorInstanceId,
          connector_id: source.connectorId,
          notices,
          object: "source_removals",
          removals,
        });
      } catch (err) {
        return ctx.handleError(res, err);
      }
    }
  );

  app.post(
    "/_ref/connections/:connectorInstanceId/removals/bring-back",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const { scope, source } = await resolveSource(req, ["active", "paused"]);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const stream = listName(body);
        const { from, to } = body;
        if (stream === null || !isServerInstant(from) || !isServerInstant(to) || from > to) {
          return ctx.pdppError(res, 400, "invalid_request", "Send list, from and to as the removals request gave them.");
        }
        const broughtBack = await ctx.bringBackRemovals(
          scope,
          { connector_id: source.connectorId, connector_instance_id: source.connectorInstanceId },
          { from, stream, to },
          now()
        );
        return res.json({
          brought_back: broughtBack,
          connection_id: source.connectorInstanceId,
          list: stream,
          object: "source_removals_brought_back",
        });
      } catch (err) {
        return ctx.handleError(res, err);
      }
    }
  );

  app.post(
    "/_ref/connections/:connectorInstanceId/removals/confirm",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const { scope, source } = await resolveSource(req, ["active", "paused"]);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const stream = listName(body);
        const { to } = body;
        if (stream === null || !isServerInstant(to)) {
          return ctx.pdppError(res, 400, "invalid_request", "Send list and to as the removals request gave them.");
        }
        // The owner answers what the page showed. What the source removed since then still gives a notice.
        const answeredTo = to < now() ? to : now();
        await ctx.confirmRemovals(scope, { connectorInstanceId: source.connectorInstanceId, stream }, answeredTo);
        return res.json({
          answered_to: answeredTo,
          connection_id: source.connectorInstanceId,
          list: stream,
          object: "source_removals_confirmed",
        });
      } catch (err) {
        return ctx.handleError(res, err);
      }
    }
  );
}
